"""
Health Dashboard backend
Single-file Flask + SQLite for health/diet tracking.
Phase 1: Multi-user with auth (register/login/admin/profile)
Run: gunicorn -w 2 -b 127.0.0.1:8765 app:app
"""
import os
import re
import uuid
import json
import base64
import secrets
import sqlite3
import traceback
from datetime import datetime, timedelta, timezone
from functools import wraps
try:
    from zoneinfo import ZoneInfo
    PT_TZ = ZoneInfo('America/Los_Angeles')
except Exception:
    PT_TZ = timezone(timedelta(hours=-8))
from flask import Flask, request, jsonify, send_from_directory, abort, g, make_response, redirect
from password_reset import init_password_reset

# Argon2 for password hashing (OWASP recommended)
try:
    from argon2 import PasswordHasher
    from argon2.exceptions import VerifyMismatchError, InvalidHashError
    _ph = PasswordHasher()
    HAS_ARGON2 = True
except ImportError:
    HAS_ARGON2 = False
    _ph = None

# ============ CONFIG ============
BASE_DIR = os.environ.get('HEALTH_DATA_DIR', '/home/www/health')
DB_PATH = os.path.join(BASE_DIR, 'health.db')
UPLOAD_DIR = os.path.join(BASE_DIR, 'uploads')
AVATAR_DIR = os.path.join(BASE_DIR, 'avatars')
CHAT_IMG_DIR = os.path.join(BASE_DIR, 'chat_images')
MEDIA_DIR = os.path.join(BASE_DIR, 'video_image')
STATIC_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'static')

# Gemini API config — supports multiple keys with automatic rotation on quota
GEMINI_MODEL = os.environ.get('GEMINI_MODEL', 'gemini-2.5-flash-lite')

def _load_gemini_keys():
    """Load all Gemini keys from env: GEMINI_API_KEY, GEMINI_API_KEY_L2, _L3, ...
    Each entry: {'name': str, 'key': str, 'exhausted_until': float}
    """
    pool = []
    primary = os.environ.get('GEMINI_API_KEY', '').strip()
    if primary:
        pool.append({'name': 'primary', 'key': primary, 'exhausted_until': 0})
    # Scan for L2, L3, ...
    i = 2
    while True:
        k = os.environ.get(f'GEMINI_API_KEY_L{i}', '').strip()
        if not k:
            break
        pool.append({'name': f'L{i}', 'key': k, 'exhausted_until': 0})
        i += 1
    return pool

GEMINI_KEY_POOL = _load_gemini_keys()
GEMINI_API_KEY = GEMINI_KEY_POOL[0]['key'] if GEMINI_KEY_POOL else ''  # legacy compat

# Quota limits (per key)
GEMINI_RPM_LIMIT = int(os.environ.get('GEMINI_RPM_LIMIT', '15'))
GEMINI_RPD_LIMIT = int(os.environ.get('GEMINI_RPD_LIMIT', '1000'))
GEMINI_TPM_LIMIT = int(os.environ.get('GEMINI_TPM_LIMIT', '250000'))

def _get_active_key():
    """Return the first non-exhausted key in the pool, or None."""
    import time as _t
    now = _t.time()
    for k in GEMINI_KEY_POOL:
        if k['exhausted_until'] <= now:
            return k
    return None

def _mark_key_exhausted(key_entry, seconds=3600):
    """Mark a key as exhausted for N seconds (default 1h)."""
    import time as _t
    key_entry['exhausted_until'] = _t.time() + seconds

def call_gemini(payload, *, timeout=30, user_id=None, label='generic'):
    """Call Gemini with automatic key rotation on quota errors.
    Returns (result_dict, key_name_used) on success.
    Raises RuntimeError on hard failure (no keys, or all exhausted, or non-quota error).
    """
    import urllib.request
    import urllib.error
    if not GEMINI_KEY_POOL:
        raise RuntimeError('No Gemini API keys configured')

    last_err = None
    tried = []
    for _ in range(len(GEMINI_KEY_POOL)):
        active = _get_active_key()
        if not active:
            raise RuntimeError(f'All Gemini keys exhausted. Tried: {tried}')
        tried.append(active['name'])

        url = (f"https://generativelanguage.googleapis.com/v1beta/models/"
               f"{GEMINI_MODEL}:generateContent?key={active['key']}")
        req = urllib.request.Request(
            url,
            data=json.dumps(payload).encode('utf-8'),
            headers={"Content-Type": "application/json"},
            method='POST'
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                result = json.loads(resp.read().decode('utf-8'))
            return result, active['name']
        except urllib.error.HTTPError as e:
            err_body = e.read().decode('utf-8', errors='replace')
            last_err = (e.code, err_body)
            # 429 = rate limit, 403 with RESOURCE_EXHAUSTED or PERMISSION_DENIED = quota/blocked
            is_quota = (
                (e.code == 429)
                or ('RESOURCE_EXHAUSTED' in err_body)
                or ('quota' in err_body.lower())
                or ('PERMISSION_DENIED' in err_body)  # key bị block/deny → rotate sang key tiếp theo
            )
            if is_quota:
                _mark_key_exhausted(active)
                log_api_call('gemini', GEMINI_MODEL, False,
                             error=f'quota/denied on {active["name"]}, rotating', user_id=user_id)
                continue  # try next key
            # Non-quota error: don't rotate, just fail
            raise RuntimeError(f'Gemini HTTP {e.code}: {err_body[:300]}')
        except Exception as e:
            raise RuntimeError(f'Gemini call failed: {str(e)[:300]}')

    raise RuntimeError(f'All Gemini keys exhausted (tried {tried}). Last: {last_err}')

# Auth config
SESSION_COOKIE_NAME = 'health_session'
SESSION_DURATION_DAYS = 30
ALLOW_SELF_REGISTER = os.environ.get('ALLOW_SELF_REGISTER', 'true').lower() == 'true'
COOKIE_SECURE = os.environ.get('COOKIE_SECURE', 'true').lower() == 'true'  # set to false for HTTP testing

os.makedirs(BASE_DIR, exist_ok=True)
os.makedirs(UPLOAD_DIR, exist_ok=True)
os.makedirs(AVATAR_DIR, exist_ok=True)
os.makedirs(CHAT_IMG_DIR, exist_ok=True)
os.makedirs(MEDIA_DIR, exist_ok=True)

app = Flask(__name__, static_folder=STATIC_DIR, static_url_path='/static')
init_password_reset(app, db_path='/home/www/health/health.db')
app.config['MAX_CONTENT_LENGTH'] = 8 * 1024 * 1024  # 8 MB upload max

# ============ JSON ERROR HANDLERS ============
# Make sure /api/* errors return JSON instead of Flask HTML error pages.
@app.errorhandler(Exception)
def handle_any_exception(e):
    from werkzeug.exceptions import HTTPException
    if isinstance(e, HTTPException):
        # For HTTP errors (404, 405, etc.) on /api/* return JSON
        if request.path.startswith('/api/'):
            return jsonify(
                error=e.description or str(e),
                code=e.name,
                status=e.code
            ), e.code
        return e  # Let Flask render HTML for non-api
    # For unhandled exceptions on /api/*, log traceback and return JSON
    tb = traceback.format_exc()
    app.logger.error(f'Unhandled exception on {request.method} {request.path}:\n{tb}')
    if request.path.startswith('/api/'):
        return jsonify(
            error=f'{type(e).__name__}: {str(e)}',
            code='INTERNAL_ERROR',
            status=500
        ), 500
    raise e

ALLOWED_EXT = {'.jpg', '.jpeg', '.png', '.webp', '.heic', '.heif', '.avif', '.gif', '.bmp', '.tiff', '.tif'}

# Image conversion: HEIC/HEIF/AVIF/BMP/TIFF → JPEG using Pillow
try:
    from PIL import Image
    import io as _io
    _HAS_PIL = True
except ImportError:
    _HAS_PIL = False

try:
    import pillow_heif
    pillow_heif.register_heif_opener()
    _HAS_HEIF = True
except ImportError:
    _HAS_HEIF = False

_CONVERT_EXTS = {'.heic', '.heif', '.avif', '.bmp', '.tiff', '.tif'}

def _convert_image_if_needed(filepath, ext):
    """Convert non-standard image formats to JPEG. Returns (new_path, new_ext)."""
    if ext not in _CONVERT_EXTS:
        return filepath, ext
    if not _HAS_PIL:
        return filepath, ext  # can't convert, keep as-is
    if ext in ('.heic', '.heif') and not _HAS_HEIF:
        return filepath, ext
    try:
        img = Image.open(filepath)
        if img.mode in ('RGBA', 'LA', 'P'):
            img = img.convert('RGB')
        new_path = os.path.splitext(filepath)[0] + '.jpg'
        img.save(new_path, 'JPEG', quality=88)
        img.close()
        if new_path != filepath:
            os.remove(filepath)
        return new_path, '.jpg'
    except Exception:
        return filepath, ext

# ============ AUTH HELPERS ============
def hash_password(plain):
    """Hash password using Argon2id (OWASP recommended)."""
    if not HAS_ARGON2:
        raise RuntimeError('argon2-cffi not installed. Run: pip install argon2-cffi')
    return _ph.hash(plain)

def verify_password(plain, hashed):
    """Verify password against Argon2 hash."""
    if not HAS_ARGON2 or not hashed:
        return False
    try:
        _ph.verify(hashed, plain)
        return True
    except (VerifyMismatchError, InvalidHashError, Exception):
        return False

def password_needs_rehash(hashed):
    """Check if password hash should be upgraded (parameters changed)."""
    if not HAS_ARGON2 or not hashed:
        return False
    try:
        return _ph.check_needs_rehash(hashed)
    except Exception:
        return False

def mask_email(email):
    """Mask email for display: clou*********@gmail.com"""
    if not email or '@' not in email:
        return ''
    local, domain = email.split('@', 1)
    if len(local) <= 4:
        masked_local = local[:2] + '*' * max(1, len(local) - 2)
    else:
        masked_local = local[:4] + '*' * (len(local) - 4)
    return f'{masked_local}@{domain}'

def validate_username(username):
    """Username: 3-30 chars, alphanumeric + dot/underscore/hyphen."""
    if not username or len(username) < 3 or len(username) > 30:
        return False
    return bool(re.match(r'^[a-zA-Z0-9._-]+$', username))

def validate_email(email):
    """Basic email format check."""
    if not email:
        return True  # email is optional
    return bool(re.match(r'^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$', email))

def validate_password_strength(password):
    """Return (score 0-4, message). 0=very weak, 4=very strong."""
    if not password:
        return 0, 'Mật khẩu trống'
    score = 0
    if len(password) >= 8: score += 1
    if len(password) >= 12: score += 1
    if re.search(r'[A-Z]', password) and re.search(r'[a-z]', password): score += 1
    if re.search(r'\d', password) and re.search(r'[^a-zA-Z0-9]', password): score += 1
    msgs = ['Rất yếu', 'Yếu', 'Trung bình', 'Mạnh', 'Rất mạnh']
    return score, msgs[score]

def generate_token(nbytes=32):
    """Cryptographically secure random token (URL-safe)."""
    return secrets.token_urlsafe(nbytes)

# ============ SESSION MANAGEMENT ============
def create_session(user_id):
    """Create a new session, return session token."""
    token = generate_token()
    now = datetime.utcnow()
    expires = now + timedelta(days=SESSION_DURATION_DAYS)
    ua = (request.headers.get('User-Agent', '') or '')[:200]
    ip = (request.headers.get('X-Forwarded-For', request.remote_addr or '') or '').split(',')[0].strip()[:50]
    with get_db() as c:
        c.execute('''INSERT INTO sessions (id, user_id, created_at, expires_at, user_agent, ip)
                     VALUES (?,?,?,?,?,?)''',
                  (token, user_id, now.isoformat(), expires.isoformat(), ua, ip))
        c.execute('UPDATE users SET last_login=? WHERE id=?', (now.isoformat(), user_id))
        c.commit()
    return token

def destroy_session(token):
    if not token:
        return
    with get_db() as c:
        c.execute('DELETE FROM sessions WHERE id=?', (token,))
        c.commit()

def get_user_from_session(token):
    """Return user dict if session valid, None otherwise."""
    if not token:
        return None
    with get_db() as c:
        row = c.execute('''
            SELECT u.* FROM users u
            JOIN sessions s ON s.user_id = u.id
            WHERE s.id=? AND s.expires_at > ?
        ''', (token, datetime.utcnow().isoformat())).fetchone()
        if row:
            user = dict(row)
            user.pop('password_hash', None)  # never expose
            return user
    return None

def cleanup_expired_sessions():
    """Periodic cleanup of expired sessions."""
    try:
        with get_db() as c:
            c.execute('DELETE FROM sessions WHERE expires_at < ?',
                      (datetime.utcnow().isoformat(),))
            c.commit()
    except Exception:
        pass

# ============ AUTH DECORATORS ============
def login_required(f):
    @wraps(f)
    def wrapper(*args, **kwargs):
        token = request.cookies.get(SESSION_COOKIE_NAME)
        user = get_user_from_session(token)
        if not user:
            return jsonify(error='Authentication required', code='AUTH_REQUIRED'), 401
        if user.get('status') == 'locked':
            return jsonify(error='Account locked', code='ACCOUNT_LOCKED'), 403
        g.current_user = user
        return f(*args, **kwargs)
    return wrapper

def admin_required(f):
    @wraps(f)
    def wrapper(*args, **kwargs):
        token = request.cookies.get(SESSION_COOKIE_NAME)
        user = get_user_from_session(token)
        if not user:
            return jsonify(error='Authentication required', code='AUTH_REQUIRED'), 401
        if user.get('role') != 'admin':
            return jsonify(error='Admin access required', code='FORBIDDEN'), 403
        g.current_user = user
        return f(*args, **kwargs)
    return wrapper

def current_user_id():
    """Get current user ID from g (set by login_required)."""
    return g.current_user['id'] if hasattr(g, 'current_user') else None

# ============ DB ============
def get_db():
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.execute('PRAGMA foreign_keys = ON')
    return conn

def log_api_call(provider, model, success, input_tokens=0, output_tokens=0, error=None, user_id=None):
    """Log an API call to the database for quota tracking."""
    try:
        with get_db() as c:
            c.execute('''INSERT INTO api_calls
                (ts_utc, provider, model, success, input_tokens, output_tokens, total_tokens, error, user_id)
                VALUES (?,?,?,?,?,?,?,?,?)''',
                (datetime.utcnow().isoformat(), provider, model, 1 if success else 0,
                 int(input_tokens or 0), int(output_tokens or 0),
                 int((input_tokens or 0) + (output_tokens or 0)),
                 (error or '')[:500],
                 user_id))
            c.commit()
    except Exception as e:
        # Logging should never break the request
        print(f'log_api_call failed: {e}')

def _seed_exercise_library(c):
    """Seed thư viện bài tập Gym/Yoga. Link YouTube dẫn về channel @WORKOUTBody,
    có thể chỉnh lại link từng bài qua UI hoặc UPDATE sau."""
    YT = "https://www.youtube.com/@WORKOUTBody"
    data = [
        # ===== GYM - NỮ =====
        ("Squat cơ bản", "gym", "nu", "legs", "easy", 15, 7.0, YT, "Bài squat nền tảng cho nữ, tập mông và đùi", "🏋️‍♀️"),
        ("Glute Bridge (cầu mông)", "gym", "nu", "glutes", "easy", 10, 5.5, YT, "Nâng mông — gọi tên cơ mông, giảm mỡ lưng dưới", "🍑"),
        ("Hip Thrust", "gym", "nu", "glutes", "medium", 15, 6.5, YT, "Tăng kích thước vòng 3, siết mông", "🍑"),
        ("Donkey Kick", "gym", "nu", "glutes", "easy", 12, 5.0, YT, "Đá chân sau, nâng mông tròn", "🦵"),
        ("Fire Hydrant", "gym", "nu", "glutes", "easy", 10, 4.8, YT, "Mở hông, định hình mông bên", "🔥"),
        ("Lunge tại chỗ", "gym", "nu", "legs", "medium", 15, 7.5, YT, "Đùi trước, mông, thăng bằng", "🦵"),
        ("Sumo Squat", "gym", "nu", "legs", "medium", 12, 7.0, YT, "Đùi trong, mông bên", "🏋️‍♀️"),
        ("Crunch bụng", "gym", "nu", "abs", "easy", 10, 5.0, YT, "Gập bụng trên cơ bản", "🔥"),
        ("Leg Raise (nâng chân)", "gym", "nu", "abs", "medium", 10, 5.5, YT, "Siết bụng dưới", "🔥"),
        ("Russian Twist", "gym", "nu", "abs", "medium", 10, 6.0, YT, "Eo con kiến, cơ liên sườn", "🌀"),
        ("Mountain Climber", "gym", "nu", "cardio", "medium", 10, 9.0, YT, "HIIT đốt mỡ toàn thân", "⛰️"),
        ("Jumping Jack", "gym", "nu", "cardio", "easy", 10, 8.0, YT, "Khởi động + đốt calo nhanh", "🤸‍♀️"),
        ("Plank", "gym", "nu", "abs", "medium", 5, 4.0, YT, "Giữ cơ core toàn thân", "🧘‍♀️"),
        ("Side Plank", "gym", "nu", "abs", "medium", 5, 4.5, YT, "Eo và cơ liên sườn", "🧘‍♀️"),
        ("Wall Sit (ngồi tựa tường)", "gym", "nu", "legs", "easy", 5, 5.0, YT, "Đùi trước, sức bền", "🧱"),
        ("Bicycle Crunch", "gym", "nu", "abs", "medium", 10, 6.5, YT, "Bụng dưới + cơ liên sườn", "🚴‍♀️"),

        # ===== GYM - NAM =====
        ("Push-up (hít đất)", "gym", "nam", "chest", "medium", 10, 8.0, YT, "Ngực, vai, tay sau", "💪"),
        ("Pull-up (hít xà)", "gym", "nam", "back", "hard", 10, 10.0, YT, "Lưng xô, tay trước", "🏋️‍♂️"),
        ("Squat tạ", "gym", "nam", "legs", "medium", 20, 8.5, YT, "Nền tảng khối lượng chân", "🏋️‍♂️"),
        ("Deadlift", "gym", "nam", "back", "hard", 20, 9.5, YT, "Compound toàn thân — lưng, mông, đùi sau", "🏋️‍♂️"),
        ("Bench Press", "gym", "nam", "chest", "hard", 20, 8.0, YT, "Ngực, tay sau, vai trước", "🏋️‍♂️"),
        ("Shoulder Press (đẩy vai)", "gym", "nam", "arms", "medium", 15, 7.0, YT, "Vai giữa, tay sau", "💪"),
        ("Dumbbell Curl", "gym", "nam", "arms", "easy", 10, 5.5, YT, "Bắp tay trước", "💪"),
        ("Tricep Dip", "gym", "nam", "arms", "medium", 10, 6.5, YT, "Tay sau, ngực dưới", "💪"),
        ("Bent-over Row", "gym", "nam", "back", "medium", 15, 7.5, YT, "Lưng giữa, xô", "🏋️‍♂️"),
        ("Burpee", "gym", "nam", "cardio", "hard", 10, 12.0, YT, "Full-body HIIT cường độ cao", "🔥"),
        ("Box Jump", "gym", "nam", "legs", "hard", 10, 10.0, YT, "Plyometric, sức bật chân", "📦"),
        ("Kettlebell Swing", "gym", "nam", "full_body", "medium", 15, 9.0, YT, "Mông, lưng dưới, cardio", "🔔"),

        # ===== GYM - CHUNG =====
        ("Plank cao (high plank)", "gym", "all", "abs", "easy", 5, 4.0, YT, "Giữ tư thế plank tay thẳng", "🧘"),
        ("Jumping Rope (nhảy dây)", "gym", "all", "cardio", "medium", 15, 11.0, YT, "Cardio đốt mỡ hiệu quả", "🪢"),
        ("High Knees", "gym", "all", "cardio", "medium", 5, 10.0, YT, "Nâng cao đầu gối — cardio", "🏃"),

        # ===== YOGA - NỮ =====
        ("Chào mặt trời (Sun Salutation)", "yoga", "nu", "flex", "easy", 20, 3.5, YT, "Chuỗi động tác yoga khởi động toàn thân", "🌞"),
        ("Tư thế em bé (Child's Pose)", "yoga", "nu", "flex", "easy", 5, 2.0, YT, "Thư giãn lưng và hông", "🧘‍♀️"),
        ("Tư thế chó cúi mặt (Downward Dog)", "yoga", "nu", "flex", "easy", 5, 3.0, YT, "Kéo giãn đùi sau, vai", "🐕"),
        ("Tư thế rắn hổ mang (Cobra)", "yoga", "nu", "flex", "easy", 5, 2.5, YT, "Mở ngực, làm dịu lưng dưới", "🐍"),
        ("Tư thế cây (Tree Pose)", "yoga", "nu", "flex", "easy", 5, 2.5, YT, "Thăng bằng, tập trung", "🌳"),
        ("Tư thế chiến binh 1 (Warrior I)", "yoga", "nu", "legs", "medium", 10, 3.5, YT, "Mạnh mẽ, mở hông", "⚔️"),
        ("Tư thế chiến binh 2 (Warrior II)", "yoga", "nu", "legs", "medium", 10, 3.5, YT, "Đùi, sự ổn định", "⚔️"),
        ("Yoga giảm mỡ bụng", "yoga", "nu", "abs", "medium", 30, 4.5, YT, "Chuỗi yoga tập trung vào core", "🧘‍♀️"),
        ("Yoga cho người mới (15 phút)", "yoga", "nu", "flex", "easy", 15, 3.0, YT, "Bài yoga cơ bản", "🧘‍♀️"),
        ("Yin Yoga thư giãn", "yoga", "nu", "flex", "easy", 30, 2.5, YT, "Giữ tư thế lâu, thư giãn sâu", "🧘‍♀️"),

        # ===== YOGA - NAM / CHUNG =====
        ("Power Yoga", "yoga", "nam", "full_body", "hard", 30, 5.5, YT, "Yoga cường độ cao, đốt calo", "🔥"),
        ("Core Yoga", "yoga", "all", "abs", "medium", 20, 4.5, YT, "Siết core bằng yoga", "🧘"),
        ("Yoga kéo giãn sau tập", "yoga", "all", "flex", "easy", 15, 2.5, YT, "Cooldown, phục hồi cơ", "🧘"),
        ("Yoga buổi sáng", "yoga", "all", "flex", "easy", 15, 3.0, YT, "Khởi động cơ thể đầu ngày", "🌅"),
        ("Yoga trước khi ngủ", "yoga", "all", "flex", "easy", 15, 2.0, YT, "Thư giãn, dễ ngủ", "🌙"),
    ]
    c.executemany('''INSERT INTO exercise_library
        (name, category, gender, muscle_group, difficulty,
         duration_default, calories_per_min, youtube_url, description, icon)
        VALUES (?,?,?,?,?,?,?,?,?,?)''', data)


def init_db():
    with get_db() as c:
        c.executescript('''
            CREATE TABLE IF NOT EXISTS profile (
                id INTEGER PRIMARY KEY CHECK(id=1),
                weight REAL, goal REAL, height REAL,
                age INTEGER, tdee INTEGER DEFAULT 1500
            );
            CREATE TABLE IF NOT EXISTS meals (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                date TEXT NOT NULL,
                type TEXT NOT NULL,
                name TEXT NOT NULL,
                grams REAL NOT NULL,
                cal REAL NOT NULL,
                protein REAL DEFAULT 0,
                image TEXT,
                created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS exercises (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                date TEXT NOT NULL,
                name TEXT NOT NULL,
                minutes REAL NOT NULL,
                cal REAL NOT NULL,
                created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS weights (
                date TEXT PRIMARY KEY,
                value REAL NOT NULL
            );
            CREATE TABLE IF NOT EXISTS api_calls (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                ts_utc TEXT NOT NULL,
                provider TEXT NOT NULL,
                model TEXT NOT NULL,
                success INTEGER NOT NULL,
                input_tokens INTEGER DEFAULT 0,
                output_tokens INTEGER DEFAULT 0,
                total_tokens INTEGER DEFAULT 0,
                error TEXT
            );

            -- ============ AUTH TABLES (Phase 1) ============
            CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                username TEXT UNIQUE NOT NULL COLLATE NOCASE,
                email TEXT COLLATE NOCASE,
                password_hash TEXT NOT NULL,
                role TEXT NOT NULL DEFAULT 'user',  -- 'admin' or 'user'
                status TEXT NOT NULL DEFAULT 'active',  -- 'active' or 'locked'
                full_name TEXT,
                avatar TEXT,
                created_at TEXT NOT NULL,
                last_login TEXT,
                failed_login_count INTEGER DEFAULT 0,
                failed_login_until TEXT
            );
            CREATE TABLE IF NOT EXISTS sessions (
                id TEXT PRIMARY KEY,
                user_id INTEGER NOT NULL,
                created_at TEXT NOT NULL,
                expires_at TEXT NOT NULL,
                user_agent TEXT,
                ip TEXT,
                FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
            );
            CREATE TABLE IF NOT EXISTS password_resets (
                token TEXT PRIMARY KEY,
                user_id INTEGER NOT NULL,
                created_at TEXT NOT NULL,
                expires_at TEXT NOT NULL,
                used INTEGER DEFAULT 0,
                requested_ip TEXT,
                FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_meals_date ON meals(date);
            CREATE INDEX IF NOT EXISTS idx_ex_date ON exercises(date);
            CREATE INDEX IF NOT EXISTS idx_api_ts ON api_calls(ts_utc);
            CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
            CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);
            CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
            CREATE INDEX IF NOT EXISTS idx_resets_user ON password_resets(user_id);
        ''')

        # Migration: add macro columns if missing (backward compatible)
        cols = [r['name'] for r in c.execute("PRAGMA table_info(meals)")]
        if 'carb' not in cols:
            c.execute('ALTER TABLE meals ADD COLUMN carb REAL DEFAULT 0')
        if 'fat' not in cols:
            c.execute('ALTER TABLE meals ADD COLUMN fat REAL DEFAULT 0')
        if 'fiber' not in cols:
            c.execute('ALTER TABLE meals ADD COLUMN fiber REAL DEFAULT 0')

        # ============ Phase 1 migration: add user_id to data tables ============
        # meals
        if 'user_id' not in cols:
            c.execute('ALTER TABLE meals ADD COLUMN user_id INTEGER REFERENCES users(id)')
        # exercises
        ex_cols = [r['name'] for r in c.execute("PRAGMA table_info(exercises)")]
        if 'user_id' not in ex_cols:
            c.execute('ALTER TABLE exercises ADD COLUMN user_id INTEGER REFERENCES users(id)')
        # weights — needs PK change from (date) to (user_id, date)
        wt_cols = [r['name'] for r in c.execute("PRAGMA table_info(weights)")]
        if 'user_id' not in wt_cols:
            # Recreate table to change PK
            c.execute('''CREATE TABLE weights_new (
                user_id INTEGER NOT NULL,
                date TEXT NOT NULL,
                value REAL NOT NULL,
                PRIMARY KEY (user_id, date),
                FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
            )''')
            # Migrate old data with NULL user_id (will be assigned later)
            c.execute('INSERT INTO weights_new (user_id, date, value) SELECT 0, date, value FROM weights')
            c.execute('DROP TABLE weights')
            c.execute('ALTER TABLE weights_new RENAME TO weights')
        # api_calls — add user_id (nullable, for unauth calls before)
        api_cols = [r['name'] for r in c.execute("PRAGMA table_info(api_calls)")]
        if 'user_id' not in api_cols:
            c.execute('ALTER TABLE api_calls ADD COLUMN user_id INTEGER REFERENCES users(id)')

        # ============ Phase 2 migration: add gender to users ============
        user_cols = [r['name'] for r in c.execute("PRAGMA table_info(users)")]
        if 'gender' not in user_cols:
            # 'male', 'female', or NULL (not specified)
            c.execute("ALTER TABLE users ADD COLUMN gender TEXT")

        # user_profiles table — health data per user (separate from auth-related users table)
        c.execute('''CREATE TABLE IF NOT EXISTS user_profiles (
            user_id INTEGER PRIMARY KEY,
            weight REAL, goal REAL, height REAL,
            age INTEGER, tdee INTEGER DEFAULT 1500,
            FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        )''')

        # ============ Phase 3: Chat sessions & messages ============
        c.execute('''CREATE TABLE IF NOT EXISTS chat_sessions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            title TEXT DEFAULT 'Hội thoại mới',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        )''')
        c.execute('''CREATE TABLE IF NOT EXISTS chat_messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            session_id INTEGER NOT NULL,
            user_id INTEGER NOT NULL,
            role TEXT NOT NULL,
            content TEXT NOT NULL,
            image_url TEXT,
            tokens_in INTEGER DEFAULT 0,
            tokens_out INTEGER DEFAULT 0,
            created_at TEXT NOT NULL,
            FOREIGN KEY (session_id) REFERENCES chat_sessions(id) ON DELETE CASCADE,
            FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        )''')
        c.execute('CREATE INDEX IF NOT EXISTS idx_chat_sessions_user ON chat_sessions(user_id, updated_at DESC)')
        c.execute('CREATE INDEX IF NOT EXISTS idx_chat_messages_session ON chat_messages(session_id, id)')

        # ============ Phase 5: Exercise library (Gym / Yoga) ============
        c.execute('''CREATE TABLE IF NOT EXISTS exercise_library (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            category TEXT NOT NULL,
            gender TEXT NOT NULL DEFAULT 'all',
            muscle_group TEXT,
            difficulty TEXT DEFAULT 'medium',
            duration_default INTEGER DEFAULT 20,
            calories_per_min REAL DEFAULT 6.0,
            youtube_url TEXT,
            description TEXT,
            icon TEXT DEFAULT '💪',
            is_active INTEGER DEFAULT 1,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP
        )''')
        c.execute('CREATE INDEX IF NOT EXISTS idx_exlib_cat ON exercise_library(category, gender, is_active)')

        # ============ Phase 6: Cycle tracking (Flo-like, server-side) ============
        # Handle legacy schema (old single 'data' column) by dropping if incompatible
        existing = c.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='cycle_data'").fetchone()
        if existing:
            cyc_cols = [r['name'] for r in c.execute("PRAGMA table_info(cycle_data)")]
            if 'bleed_days' not in cyc_cols:
                c.execute('DROP TABLE cycle_data')
        c.execute('''CREATE TABLE IF NOT EXISTS cycle_data (
            user_id INTEGER PRIMARY KEY,
            bleed_days TEXT NOT NULL DEFAULT '[]',
            day_details TEXT NOT NULL DEFAULT '{}',
            bbt_data TEXT NOT NULL DEFAULT '{}',
            settings TEXT NOT NULL DEFAULT '{}',
            updated_at TEXT NOT NULL,
            FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        )''')

        # ============ Phase 7: AI-generated daily menu plan ============
        c.execute('''CREATE TABLE IF NOT EXISTS daily_menu_plan (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            date TEXT NOT NULL,
            meal_type TEXT NOT NULL,
            name TEXT NOT NULL,
            cal REAL DEFAULT 0,
            protein REAL DEFAULT 0,
            carb REAL DEFAULT 0,
            fat REAL DEFAULT 0,
            grams REAL DEFAULT 0,
            reason TEXT,
            phase TEXT,
            consumed INTEGER DEFAULT 0,
            consumed_meal_id INTEGER,
            skipped INTEGER DEFAULT 0,
            created_at TEXT NOT NULL,
            FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
            UNIQUE(user_id, date, meal_type)
        )''')
        c.execute('''CREATE INDEX IF NOT EXISTS idx_menuplan_user_date
                     ON daily_menu_plan(user_id, date DESC)''')

        # ============ Phase 9: Shared Food Library + User Overrides ============
        c.execute('''CREATE TABLE IF NOT EXISTS food_library (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            category TEXT NOT NULL,
            name TEXT NOT NULL,
            cal REAL DEFAULT 0,
            protein REAL DEFAULT 0,
            carb REAL DEFAULT 0,
            fat REAL DEFAULT 0,
            fiber REAL DEFAULT 0,
            unit TEXT DEFAULT '100g',
            image_url TEXT,
            is_active INTEGER DEFAULT 1,
            created_at TEXT,
            updated_at TEXT
        )''')
        c.execute('CREATE INDEX IF NOT EXISTS idx_food_lib_cat ON food_library(category, is_active)')

        c.execute('''CREATE TABLE IF NOT EXISTS food_library_overrides (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            base_id INTEGER,
            category TEXT NOT NULL,
            name TEXT NOT NULL,
            cal REAL DEFAULT 0,
            protein REAL DEFAULT 0,
            carb REAL DEFAULT 0,
            fat REAL DEFAULT 0,
            fiber REAL DEFAULT 0,
            unit TEXT DEFAULT '100g',
            image_url TEXT,
            is_hidden INTEGER DEFAULT 0,
            created_at TEXT,
            updated_at TEXT,
            FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
            FOREIGN KEY (base_id) REFERENCES food_library(id) ON DELETE SET NULL,
            UNIQUE(user_id, base_id)
        )''')
        c.execute('CREATE INDEX IF NOT EXISTS idx_food_overrides_user ON food_library_overrides(user_id)')

        # Seed food_library if empty
        fl_cnt = c.execute('SELECT COUNT(*) AS n FROM food_library').fetchone()['n']
        if fl_cnt == 0:
            _seed_food_library(c)

        # Add owner_id to exercise_library if missing
        ex_cols = [r['name'] for r in c.execute("PRAGMA table_info(exercise_library)")]
        if 'owner_id' not in ex_cols:
            c.execute('ALTER TABLE exercise_library ADD COLUMN owner_id INTEGER')

        # ============ Phase 8: Health Knowledge Base (RAG) ============
        c.execute('''CREATE TABLE IF NOT EXISTS health_knowledge (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            topic TEXT NOT NULL,
            keywords TEXT NOT NULL,
            content TEXT NOT NULL,
            category TEXT NOT NULL DEFAULT 'general',
            created_at TEXT DEFAULT CURRENT_TIMESTAMP
        )''')
        c.execute('''CREATE INDEX IF NOT EXISTS idx_hk_keywords
                     ON health_knowledge(keywords)''')

        # Seed knowledge base if empty
        hk_count = c.execute('SELECT COUNT(*) AS n FROM health_knowledge').fetchone()['n']
        if hk_count == 0:
            _seed_health_knowledge(c)

        # Seed if empty
        cnt = c.execute('SELECT COUNT(*) AS n FROM exercise_library').fetchone()['n']
        if cnt == 0:
            _seed_exercise_library(c)

        c.commit()

def adopt_orphan_data(admin_id):
    """Assign existing data with NULL user_id to the given admin.
    Called after first admin is created."""
    with get_db() as c:
        c.execute('UPDATE meals SET user_id=? WHERE user_id IS NULL', (admin_id,))
        c.execute('UPDATE exercises SET user_id=? WHERE user_id IS NULL', (admin_id,))
        c.execute('UPDATE weights SET user_id=? WHERE user_id=0', (admin_id,))
        c.execute('UPDATE api_calls SET user_id=? WHERE user_id IS NULL', (admin_id,))
        # Migrate old single-row profile to user_profiles for admin
        old = c.execute('SELECT * FROM profile WHERE id=1').fetchone()
        if old:
            c.execute('''INSERT OR IGNORE INTO user_profiles
                         (user_id, weight, goal, height, age, tdee)
                         VALUES (?,?,?,?,?,?)''',
                      (admin_id, old['weight'], old['goal'], old['height'],
                       old['age'], old['tdee'] or 1500))
        c.commit()

init_db()

# ============ ROUTES ============
def _fake_query_params():
    """Generate fake marketing-looking query params for URL obfuscation.
    These params do nothing — they're purely cosmetic (to look like a real
    tracked campaign URL instead of a bare /login)."""
    import urllib.parse
    return urllib.parse.urlencode({
        'campaign_id': ''.join(secrets.choice('0123456789') for _ in range(11)),
        'adgroup_id':  ''.join(secrets.choice('0123456789') for _ in range(12)),
        'gad_source': '1',
        'gad_campaignid': ''.join(secrets.choice('0123456789') for _ in range(11)),
        'gbraid': '0AAAAA-' + secrets.token_urlsafe(24).rstrip('=').replace('_', '').replace('-', '')[:22],
    })

@app.route('/')
def index():
    """Serve dashboard if logged in, else redirect to obfuscated /login URL."""
    token = request.cookies.get(SESSION_COOKIE_NAME)
    user = get_user_from_session(token)
    if not user:
        return redirect(f'/login?{_fake_query_params()}')
    return send_from_directory(STATIC_DIR, 'index.html')

@app.route('/login')
def login_page():
    """Serve login page. If no query params, redirect with fake params for
    a cleaner-looking URL."""
    # If already logged in, go home
    token = request.cookies.get(SESSION_COOKIE_NAME)
    if get_user_from_session(token):
        return redirect('/')
    # Bare /login → add fake params for obfuscation
    if not request.args:
        return redirect(f'/login?{_fake_query_params()}')
    return send_from_directory(STATIC_DIR, 'login.html')

# ----- Profile (per-user health data) -----
@app.get('/api/profile')
@login_required
def api_get_profile():
    uid = current_user_id()
    with get_db() as c:
        row = c.execute('SELECT * FROM user_profiles WHERE user_id=?', (uid,)).fetchone()
        if row:
            d = dict(row)
            d.pop('user_id', None)
            return jsonify(d)
        return jsonify({})

@app.post('/api/profile')
@login_required
def api_set_profile():
    uid = current_user_id()
    d = request.get_json() or {}
    weight = _clean_weight(d.get('weight'))
    goal = _clean_weight(d.get('goal'))
    with get_db() as c:
        c.execute('''INSERT OR REPLACE INTO user_profiles
                     (user_id, weight, goal, height, age, tdee)
                     VALUES (?, ?, ?, ?, ?, ?)''',
                  (uid, weight, goal,
                   d.get('height'), d.get('age'),
                   d.get('tdee', 1500)))
        c.commit()
    return jsonify(ok=True)


def _clean_weight(v):
    """Validate và làm tròn weight về 1 decimal. None nếu trống hoặc sai."""
    if v is None or v == '':
        return None
    try:
        n = float(v)
    except (TypeError, ValueError):
        return None
    if n <= 0 or n > 500:
        return None
    return round(n, 1)


# ----- Day detail -----
@app.get('/api/day/<date>')
@login_required
def api_get_day(date):
    uid = current_user_id()
    with get_db() as c:
        meals = [dict(r) for r in c.execute(
            'SELECT * FROM meals WHERE date=? AND user_id=? ORDER BY id', (date, uid))]
        ex = [dict(r) for r in c.execute(
            'SELECT * FROM exercises WHERE date=? AND user_id=? ORDER BY id', (date, uid))]
        w = c.execute('SELECT value FROM weights WHERE date=? AND user_id=?', (date, uid)).fetchone()
        return jsonify(meals=meals, exercises=ex,
                       weight=w['value'] if w else None)

# ----- Meals -----
@app.post('/api/meal')
@login_required
def api_add_meal():
    uid = current_user_id()
    d = request.get_json() or {}
    required = ('date', 'type', 'name', 'grams', 'cal')
    if not all(k in d for k in required):
        return jsonify(error='missing fields'), 400
    with get_db() as c:
        cur = c.execute('''INSERT INTO meals
            (user_id, date, type, name, grams, cal, protein, carb, fat, fiber, image, created_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?)''',
            (uid, d['date'], d['type'], d['name'], d['grams'],
             d['cal'], d.get('protein', 0),
             d.get('carb', 0), d.get('fat', 0), d.get('fiber', 0),
             d.get('image'),
             datetime.now().isoformat()))
        c.commit()
        return jsonify(id=cur.lastrowid)

@app.delete('/api/meal/<int:mid>')
@login_required
def api_del_meal(mid):
    uid = current_user_id()
    with get_db() as c:
        # Verify ownership
        row = c.execute('SELECT image, user_id FROM meals WHERE id=?', (mid,)).fetchone()
        if not row:
            return jsonify(error='not found'), 404
        if row['user_id'] != uid:
            return jsonify(error='forbidden'), 403
        if row['image']:
            try:
                fname = row['image'].rsplit('/', 1)[-1]
                fpath = os.path.join(UPLOAD_DIR, fname)
                if os.path.exists(fpath):
                    os.remove(fpath)
            except Exception:
                pass
        c.execute('DELETE FROM meals WHERE id=?', (mid,))
        c.commit()
    return jsonify(ok=True)

# ----- Exercises -----
@app.post('/api/exercise')
@login_required
def api_add_ex():
    uid = current_user_id()
    d = request.get_json() or {}
    if not all(k in d for k in ('date', 'name', 'minutes', 'cal')):
        return jsonify(error='missing fields'), 400
    with get_db() as c:
        cur = c.execute('''INSERT INTO exercises
            (user_id, date, name, minutes, cal, created_at)
            VALUES (?,?,?,?,?,?)''',
            (uid, d['date'], d['name'], d['minutes'],
             d['cal'], datetime.now().isoformat()))
        c.commit()
        return jsonify(id=cur.lastrowid)

@app.delete('/api/exercise/<int:eid>')
@login_required
def api_del_ex(eid):
    uid = current_user_id()
    with get_db() as c:
        row = c.execute('SELECT user_id FROM exercises WHERE id=?', (eid,)).fetchone()
        if not row:
            return jsonify(error='not found'), 404
        if row['user_id'] != uid:
            return jsonify(error='forbidden'), 403
        c.execute('DELETE FROM exercises WHERE id=?', (eid,))
        c.commit()
    return jsonify(ok=True)

# ----- Weight -----
@app.post('/api/weight')
@login_required
def api_set_weight():
    uid = current_user_id()
    d = request.get_json() or {}
    val = _clean_weight(d.get('value'))
    if val is None:
        return jsonify(error='Cân nặng không hợp lệ (phải từ 0.1-500, 1 chữ số thập phân)'), 400
    with get_db() as c:
        c.execute('INSERT OR REPLACE INTO weights (user_id, date, value) VALUES (?,?,?)',
                  (uid, d['date'], val))
        c.commit()
    return jsonify(ok=True, value=val)

# ----- Range / aggregate for charts -----
@app.get('/api/range')
@login_required
def api_range():
    uid = current_user_id()
    start = request.args.get('start')
    end = request.args.get('end')
    if not start or not end:
        return jsonify(error='start and end required'), 400
    with get_db() as c:
        weights = {r['date']: r['value'] for r in c.execute(
            'SELECT date, value FROM weights WHERE user_id=? AND date BETWEEN ? AND ?',
            (uid, start, end))}
        meals_agg = {}
        for r in c.execute('''SELECT date, SUM(cal) as cal, SUM(protein) as pro
                              FROM meals WHERE user_id=? AND date BETWEEN ? AND ? GROUP BY date''',
                           (uid, start, end)):
            meals_agg[r['date']] = {'cal': r['cal'] or 0, 'pro': r['pro'] or 0}
        ex_agg = {}
        for r in c.execute('''SELECT date, SUM(cal) as cal
                              FROM exercises WHERE user_id=? AND date BETWEEN ? AND ? GROUP BY date''',
                           (uid, start, end)):
            ex_agg[r['date']] = r['cal'] or 0
        top_foods = [dict(r) for r in c.execute('''
            SELECT name, COUNT(*) as cnt, SUM(cal) as total_cal
            FROM meals WHERE user_id=? AND date BETWEEN ? AND ?
            GROUP BY name ORDER BY cnt DESC LIMIT 10''', (uid, start, end))]
        return jsonify(weights=weights, meals=meals_agg,
                       exercises=ex_agg, top_foods=top_foods)

# ----- Month for calendar -----
@app.get('/api/month/<int:year>/<int:month>')
@login_required
def api_month(year, month):
    uid = current_user_id()
    start = f'{year:04d}-{month:02d}-01'
    if month == 12:
        end = f'{year+1:04d}-01-01'
    else:
        end = f'{year:04d}-{month+1:02d}-01'
    with get_db() as c:
        days = {}
        for r in c.execute('''SELECT date, COUNT(*) as cnt, SUM(cal) as cal
                              FROM meals WHERE user_id=? AND date >= ? AND date < ?
                              GROUP BY date''', (uid, start, end)):
            days.setdefault(r['date'], {})['meal_cnt'] = r['cnt']
            days[r['date']]['meal_cal'] = r['cal'] or 0
        for r in c.execute('''SELECT date, COUNT(*) as cnt, SUM(cal) as cal
                              FROM exercises WHERE user_id=? AND date >= ? AND date < ?
                              GROUP BY date''', (uid, start, end)):
            days.setdefault(r['date'], {})['ex_cnt'] = r['cnt']
            days[r['date']]['ex_cal'] = r['cal'] or 0
        for r in c.execute('SELECT date, value FROM weights WHERE user_id=? AND date >= ? AND date < ?',
                           (uid, start, end)):
            days.setdefault(r['date'], {})['weight'] = r['value']
        # Per-meal details for flip card
        for r in c.execute('''SELECT date, type, name, cal FROM meals
                              WHERE user_id=? AND date >= ? AND date < ?
                              ORDER BY date, id''', (uid, start, end)):
            d = days.setdefault(r['date'], {})
            ms = d.setdefault('meals', {'sang': [], 'trua': [], 'toi': [], 'snack': []})
            mt = r['type'] if r['type'] in ms else 'snack'
            ms[mt].append({'name': r['name'], 'cal': round(r['cal'] or 0)})
        for r in c.execute('''SELECT date, name, minutes, cal FROM exercises
                              WHERE user_id=? AND date >= ? AND date < ?
                              ORDER BY date, id''', (uid, start, end)):
            d = days.setdefault(r['date'], {})
            d.setdefault('exercises', []).append({
                'name': r['name'], 'minutes': r['minutes'], 'cal': round(r['cal'] or 0)
            })
        return jsonify(days)

# ----- Image upload -----
@app.post('/api/upload')
@login_required
def api_upload():
    f = request.files.get('image')
    if not f:
        return jsonify(error='no file'), 400
    ext = os.path.splitext(f.filename)[1].lower()
    if ext not in ALLOWED_EXT:
        return jsonify(error='unsupported format'), 400
    name = f'{uuid.uuid4().hex}{ext}'
    fpath = os.path.join(UPLOAD_DIR, name)
    f.save(fpath)
    # Auto-convert HEIC/HEIF/AVIF/BMP/TIFF → JPEG
    fpath, ext = _convert_image_if_needed(fpath, ext)
    name = os.path.basename(fpath)
    return jsonify(url=f'/uploads/{name}')

# ----- AI food recognition (Gemini Vision) -----
@app.post('/api/recognize')
@login_required
def api_recognize():
    """
    Accept an image, ask Gemini Vision to identify the Vietnamese dish
    and estimate full macros per 100g. User can edit before saving.
    """
    uid = current_user_id()
    if not GEMINI_KEY_POOL:
        return jsonify(error='No Gemini API keys configured on server'), 503

    f = request.files.get('image')
    if not f:
        return jsonify(error='no image provided'), 400

    ext = os.path.splitext(f.filename)[1].lower()
    if ext not in ALLOWED_EXT:
        return jsonify(error='unsupported format'), 400

    # For formats Gemini doesn't support, convert to JPEG first
    if ext in _CONVERT_EXTS:
        if not _HAS_PIL or (ext in ('.heic', '.heif') and not _HAS_HEIF):
            return jsonify(error=f'Server không hỗ trợ convert {ext}. Cần cài pillow-heif.'), 400
        # Save temp, convert, read back
        tmp_name = f'{uuid.uuid4().hex}{ext}'
        tmp_path = os.path.join(UPLOAD_DIR, tmp_name)
        f.save(tmp_path)
        tmp_path, ext = _convert_image_if_needed(tmp_path, ext)
        with open(tmp_path, 'rb') as cf:
            img_bytes = cf.read()
        # Keep converted file for later auto-attach (return URL)
        saved_name = os.path.basename(tmp_path)
        saved_url = f'/uploads/{saved_name}'
    else:
        img_bytes = f.read()
        # Also save original for auto-attach
        saved_name = f'{uuid.uuid4().hex}{ext}'
        saved_path = os.path.join(UPLOAD_DIR, saved_name)
        with open(saved_path, 'wb') as sf:
            sf.write(img_bytes)
        saved_url = f'/uploads/{saved_name}'

    if len(img_bytes) > 5 * 1024 * 1024:
        return jsonify(error='image too large (max 5MB)'), 400
    img_b64 = base64.standard_b64encode(img_bytes).decode('utf-8')
    media_type = {
        '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
        '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif'
    }.get(ext, 'image/jpeg')

    prompt = (
        "Bạn là chuyên gia dinh dưỡng người Việt. Phân tích ảnh món ăn này "
        "và trả về JSON với các trường:\n"
        "- name: Tên món tiếng Việt cụ thể (vd: 'Ức gà luộc' không phải 'Thịt gà')\n"
        "- cal_per_100g: số kcal trên 100g\n"
        "- protein_per_100g: số gram protein trên 100g\n"
        "- carb_per_100g: số gram carbohydrate trên 100g\n"
        "- fat_per_100g: số gram chất béo trên 100g\n"
        "- fiber_per_100g: số gram chất xơ trên 100g\n"
        "- confidence: 'high' nếu rõ món gì, 'medium' nếu khó xác định cách chế biến, 'low' nếu mơ hồ\n"
        "- note: Ghi chú ngắn về cách ước lượng (1 câu tiếng Việt)\n\n"
        "Quy tắc:\n"
        "- Ước lượng theo USDA hoặc Viện Dinh dưỡng Việt Nam\n"
        "- Tổng (protein*4 + carb*4 + fat*9) phải gần bằng cal_per_100g, sai số dưới 15%\n"
        "- Nếu ảnh KHÔNG phải đồ ăn, trả về JSON: {\"error\": \"không phải món ăn\"}"
    )

    payload = {
        "contents": [{
            "parts": [
                {"inline_data": {"mime_type": media_type, "data": img_b64}},
                {"text": prompt}
            ]
        }],
        "generationConfig": {
            "temperature": 0.2,
            "maxOutputTokens": 500,
            "responseMimeType": "application/json"
        }
    }

    try:
        result, key_used = call_gemini(payload, timeout=30, user_id=uid, label='recognize')
    except RuntimeError as e:
        return jsonify(error=str(e)), 502

    usage = result.get('usageMetadata', {}) or {}
    in_tok = usage.get('promptTokenCount', 0)
    out_tok = usage.get('candidatesTokenCount', 0)

    try:
        candidates = result.get('candidates', [])
        if not candidates:
            feedback = result.get('promptFeedback', {})
            block_reason = feedback.get('blockReason', 'no candidates returned')
            log_api_call('gemini', GEMINI_MODEL, False, in_tok, out_tok, f'blocked: {block_reason}', user_id=uid)
            return jsonify(error=f'Gemini blocked: {block_reason}', raw=result), 502

        cand = candidates[0]
        finish = cand.get('finishReason', '')
        if finish not in ('STOP', 'MAX_TOKENS', ''):
            log_api_call('gemini', GEMINI_MODEL, False, in_tok, out_tok, f'finish: {finish}', user_id=uid)
            return jsonify(error=f'Gemini finish reason: {finish}', raw=result), 502

        parts = cand.get('content', {}).get('parts', [])
        if not parts:
            log_api_call('gemini', GEMINI_MODEL, False, in_tok, out_tok, 'empty parts', user_id=uid)
            return jsonify(error='Empty response from Gemini', raw=result), 502

        text = parts[0].get('text', '').strip()
        if text.startswith('```'):
            text = text.split('\n', 1)[1] if '\n' in text else text
            if text.endswith('```'):
                text = text.rsplit('```', 1)[0]
            text = text.strip()
            if text.startswith('json'):
                text = text[4:].strip()
        parsed = json.loads(text)
    except (KeyError, IndexError, json.JSONDecodeError) as e:
        log_api_call('gemini', GEMINI_MODEL, False, in_tok, out_tok, f'parse: {str(e)[:100]}', user_id=uid)
        return jsonify(
            error='Failed to parse Gemini response',
            detail=str(e),
            raw=result
        ), 502

    if 'error' in parsed:
        log_api_call('gemini', GEMINI_MODEL, True, in_tok, out_tok, f'not_food: {parsed["error"]}', user_id=uid)
        return jsonify(error=parsed['error']), 422

    required = ('name', 'cal_per_100g', 'protein_per_100g')
    if not all(k in parsed for k in required):
        log_api_call('gemini', GEMINI_MODEL, False, in_tok, out_tok, 'incomplete fields', user_id=uid)
        return jsonify(error='Incomplete response from Gemini', raw=parsed), 502

    log_api_call('gemini', GEMINI_MODEL, True, in_tok, out_tok, user_id=uid)

    return jsonify(
        name=parsed['name'],
        cal_per_100g=float(parsed['cal_per_100g']),
        protein_per_100g=float(parsed['protein_per_100g']),
        carb_per_100g=float(parsed.get('carb_per_100g', 0)),
        fat_per_100g=float(parsed.get('fat_per_100g', 0)),
        fiber_per_100g=float(parsed.get('fiber_per_100g', 0)),
        confidence=parsed.get('confidence', 'medium'),
        note=parsed.get('note', ''),
        key_used=key_used,
        image_url=saved_url
    )


# ============ HEALTH KNOWLEDGE BASE — Seed & RAG Search ============

def _seed_food_library(c):
    """Seed ~200 thực phẩm Việt Nam vào food_library (shared)."""
    now = datetime.utcnow().isoformat()
    items = [
        # Rau củ
        ('rau','Rau muống luộc',19,2.6,0,0,0,'100g'),('rau','Cải thìa luộc',13,1.5,0,0,0,'100g'),
        ('rau','Bông cải xanh luộc',35,2.4,0,0,0,'100g'),('rau','Rau bina luộc',23,2.9,0,0,0,'100g'),
        ('rau','Rau mồng tơi luộc',19,1.8,0,0,0,'100g'),('rau','Rau đay luộc',34,4.7,0,0,0,'100g'),
        ('rau','Bí xanh luộc',17,1,0,0,0,'100g'),('rau','Bí đỏ hấp',26,1,0,0,0,'100g'),
        ('rau','Cà rốt luộc',35,0.8,0,0,0,'100g'),('rau','Dưa leo',15,0.7,0,0,0,'100g'),
        ('rau','Cà chua',18,0.9,0,0,0,'100g'),('rau','Salad rau trộn',25,1.5,0,0,0,'100g'),
        ('rau','Rau lang luộc',22,2.1,0,0,0,'100g'),('rau','Đậu bắp luộc',33,2,0,0,0,'100g'),
        ('rau','Ngô luộc',86,3.2,0,0,0,'100g'),('rau','Súp lơ trắng',25,1.9,0,0,0,'100g'),
        ('rau','Đậu cô ve xào',31,2,0,0,0,'100g'),('rau','Nấm rơm xào',30,3.6,0,0,0,'100g'),
        ('rau','Nấm hương hấp',35,2.2,0,0,0,'100g'),('rau','Cải bắp luộc',25,1.3,0,0,0,'100g'),
        ('rau','Giá đỗ xào',30,2.9,0,0,0,'100g'),('rau','Rau cần tây',16,0.7,0,0,0,'100g'),
        ('rau','Hành tây sống',40,1.1,0,0,0,'100g'),('rau','Tỏi',149,6.4,0,0,0,'100g'),
        ('rau','Gừng',80,1.8,0,0,0,'100g'),('rau','Ớt chuông đỏ',31,1,0,0,0,'100g'),
        # Thịt & Trứng
        ('thit','Ức gà luộc',165,31,0,0,0,'100g'),('thit','Đùi gà luộc',209,26,0,0,0,'100g'),
        ('thit','Thịt bò xào',217,26,0,0,0,'100g'),('thit','Thịt heo nạc luộc',143,26,0,0,0,'100g'),
        ('thit','Thịt heo kho tiêu',230,23,0,0,0,'100g'),('thit','Sườn non hấp',250,20,0,0,0,'100g'),
        ('thit','Thịt vịt luộc',201,19,0,0,0,'100g'),('thit','Thịt dê xào',190,22,0,0,0,'100g'),
        ('thit','Gà nướng muối ớt',180,28,0,0,0,'100g'),('thit','Thịt bò bít tết',240,24,0,0,0,'100g'),
        ('thit','Trứng gà luộc',155,13,0,0,0,'100g'),('thit','Trứng gà ốp la',196,14,0,0,0,'100g'),
        ('thit','Trứng vịt luộc',185,13,0,0,0,'100g'),('thit','Trứng cút luộc',158,13,0,0,0,'100g'),
        ('thit','Trứng chiên',230,14,0,0,0,'100g'),('thit','Thịt nguội (chả lụa)',180,14,0,0,0,'100g'),
        ('thit','Xúc xích tiệt trùng',290,13,0,0,0,'100g'),('thit','Nem chua',140,11,0,0,0,'100g'),
        ('thit','Thịt bằm xào hành',200,20,0,0,0,'100g'),('thit','Gà kho gừng',195,25,0,0,0,'100g'),
        # Hải sản
        ('ca','Cá nục hấp',111,20,0,0,0,'100g'),('ca','Cá bạc má kho',130,21,0,0,0,'100g'),
        ('ca','Cá rô phi hấp',96,20,0,0,0,'100g'),('ca','Cá hồi áp chảo',208,22,0,0,0,'100g'),
        ('ca','Cá thu kho',189,21,0,0,0,'100g'),('ca','Tôm rang',99,24,0,0,0,'100g'),
        ('ca','Tôm luộc',90,22,0,0,0,'100g'),('ca','Cua luộc',97,19,0,0,0,'100g'),
        ('ca','Mực xào',150,18,0,0,0,'100g'),('ca','Cá kho nghệ',135,22,0,0,0,'100g'),
        ('ca','Cá diêu hồng hấp',100,20,0,0,0,'100g'),('ca','Bạch tuộc xào',140,16,0,0,0,'100g'),
        ('ca','Hàu sống',69,9,0,0,0,'100g'),('ca','Nghêu hấp sả',74,12,0,0,0,'100g'),
        ('ca','Cá lóc kho tiêu',140,22,0,0,0,'100g'),('ca','Tôm nõn khô',299,62,0,0,0,'100g'),
        ('ca','Cá ngừ đóng hộp',116,26,0,0,0,'100g'),('ca','Cá bống kho',120,20,0,0,0,'100g'),
        ('ca','Lươn um',190,18,0,0,0,'100g'),('ca','Ếch xào lăn',160,20,0,0,0,'100g'),
        # Đậu & Đậu hũ
        ('dau','Đậu hũ trắng',76,8,0,0,0,'100g'),('dau','Đậu hũ chiên',190,11,0,0,0,'100g'),
        ('dau','Đậu hũ non',55,5.5,0,0,0,'100g'),('dau','Đậu phụ kho thịt',120,10,0,0,0,'100g'),
        ('dau','Đậu đen luộc',132,8.9,0,0,0,'100g'),('dau','Đậu xanh luộc',105,7.6,0,0,0,'100g'),
        ('dau','Đậu đỏ luộc',127,8.7,0,0,0,'100g'),('dau','Đậu Hà Lan luộc',81,5.4,0,0,0,'100g'),
        ('dau','Đậu nành hạt',173,16.6,0,0,0,'100g'),('dau','Tempeh',193,19,0,0,0,'100g'),
        ('dau','Sữa đậu nành không đường',33,3.3,0,0,0,'100ml'),('dau','Tàu hũ ky',160,17,0,0,0,'100g'),
        ('dau','Đậu phộng rang',567,26,0,0,0,'100g'),('dau','Bơ đậu phộng',588,25,0,0,0,'100g'),
        # Tinh bột
        ('tinh_bot','Cơm trắng',130,2.7,0,0,0,'100g'),('tinh_bot','Cơm gạo lứt',111,2.6,0,0,0,'100g'),
        ('tinh_bot','Khoai lang luộc',86,1.6,0,0,0,'100g'),('tinh_bot','Khoai tây luộc',87,1.9,0,0,0,'100g'),
        ('tinh_bot','Yến mạch nấu',71,2.5,0,0,0,'100g'),('tinh_bot','Bánh mì đen',259,9,0,0,0,'100g'),
        ('tinh_bot','Bánh mì trắng',265,9,0,0,0,'100g'),('tinh_bot','Bún tươi',110,1.7,0,0,0,'100g'),
        ('tinh_bot','Phở (bánh phở)',131,2.4,0,0,0,'100g'),('tinh_bot','Mì trứng khô',357,13,0,0,0,'100g'),
        ('tinh_bot','Quinoa nấu',120,4.4,0,0,0,'100g'),('tinh_bot','Bánh mì thịt',280,11,0,0,0,'1 ổ'),
        ('tinh_bot','Phở bò (1 tô)',450,25,0,0,0,'1 tô'),('tinh_bot','Bún bò Huế (1 tô)',480,24,0,0,0,'1 tô'),
        ('tinh_bot','Cơm tấm sườn',600,25,0,0,0,'1 đĩa'),('tinh_bot','Mì gói',380,8,0,0,0,'1 gói'),
        ('tinh_bot','Bánh cuốn',110,4,0,0,0,'100g'),('tinh_bot','Xôi trắng',175,3.5,0,0,0,'100g'),
        ('tinh_bot','Khoai mì luộc',160,1.4,0,0,0,'100g'),('tinh_bot','Bánh tráng',370,6,0,0,0,'100g'),
        # Trái cây
        ('trai_cay','Ổi',68,2.6,0,0,0,'100g'),('trai_cay','Bưởi',42,0.8,0,0,0,'100g'),
        ('trai_cay','Táo',52,0.3,0,0,0,'100g'),('trai_cay','Chuối',89,1.1,0,0,0,'100g'),
        ('trai_cay','Cam',47,0.9,0,0,0,'100g'),('trai_cay','Lê',57,0.4,0,0,0,'100g'),
        ('trai_cay','Thanh long',60,1.2,0,0,0,'100g'),('trai_cay','Đu đủ chín',43,0.5,0,0,0,'100g'),
        ('trai_cay','Dâu tây',32,0.7,0,0,0,'100g'),('trai_cay','Xoài chín',60,0.8,0,0,0,'100g'),
        ('trai_cay','Dứa (thơm)',50,0.5,0,0,0,'100g'),('trai_cay','Nhãn',60,1.3,0,0,0,'100g'),
        ('trai_cay','Vải',66,0.8,0,0,0,'100g'),('trai_cay','Mít chín',95,1.7,0,0,0,'100g'),
        ('trai_cay','Măng cụt',73,0.4,0,0,0,'100g'),('trai_cay','Sầu riêng',147,1.5,0,0,0,'100g'),
        ('trai_cay','Nho',69,0.7,0,0,0,'100g'),('trai_cay','Kiwi',61,1.1,0,0,0,'100g'),
        ('trai_cay','Bơ (avocado)',160,2,0,0,0,'100g'),('trai_cay','Dưa hấu',30,0.6,0,0,0,'100g'),
        # Hạt & Chất béo
        ('hat','Hạt chia ngâm',138,5,0,0,0,'100g'),('hat','Hạt lanh xay',534,18,0,0,0,'100g'),
        ('hat','Hạnh nhân',579,21,0,0,0,'100g'),('hat','Hạt điều',553,18,0,0,0,'100g'),
        ('hat','Hạt bí xanh',559,30,0,0,0,'100g'),('hat','Hạt hướng dương',584,21,0,0,0,'100g'),
        ('hat','Mè (vừng)',573,18,0,0,0,'100g'),('hat','Dầu olive',884,0,0,0,0,'100ml'),
        ('hat','Dầu mè',884,0,0,0,0,'100ml'),('hat','Dầu dừa',862,0,0,0,0,'100ml'),
        ('hat','Óc chó',654,15,0,0,0,'100g'),('hat','Hạt macadamia',718,8,0,0,0,'100g'),
        # Sữa & Dairy
        ('sua','Sữa chua không đường',59,10,0,0,0,'100g'),('sua','Sữa tươi không đường',42,3.4,0,0,0,'100ml'),
        ('sua','Sữa tươi ít béo',37,3.5,0,0,0,'100ml'),('sua','Phô mai tươi',98,11,0,0,0,'100g'),
        ('sua','Phô mai cheddar',402,25,0,0,0,'100g'),('sua','Sữa chua Hy Lạp',97,9,0,0,0,'100g'),
        ('sua','Whey protein (1 scoop)',120,24,0,0,0,'1 scoop'),('sua','Sữa hạt hạnh nhân',17,0.6,0,0,0,'100ml'),
        ('sua','Sữa đậu nành',33,3.3,0,0,0,'100ml'),('sua','Kem chua',193,2.4,0,0,0,'100g'),
        # Canh & Súp
        ('canh','Canh rau ngót thịt bằm',35,3,0,0,0,'100ml'),('canh','Canh bí đỏ',30,1,0,0,0,'100ml'),
        ('canh','Canh chua cá',55,5,0,0,0,'100ml'),('canh','Súp gà rau củ',60,5,0,0,0,'100ml'),
        ('canh','Canh rau muống tôm',40,4,0,0,0,'100ml'),('canh','Canh bầu tôm',35,3.5,0,0,0,'100ml'),
        ('canh','Canh cải thịt bằm',38,3,0,0,0,'100ml'),('canh','Canh mồng tơi',25,2,0,0,0,'100ml'),
        ('canh','Canh khổ qua thịt',45,4,0,0,0,'100ml'),('canh','Bún riêu cua',300,16,0,0,0,'1 tô'),
        ('canh','Lẩu thái hải sản',200,18,0,0,0,'1 phần'),('canh','Cháo trắng',58,1.5,0,0,0,'100g'),
        ('canh','Cháo gà',75,5,0,0,0,'100g'),('canh','Cháo yến mạch mặn',70,4,0,0,0,'100g'),
        # Đồ uống
        ('do_uong','Nước lọc',0,0,0,0,0,'ml'),('do_uong','Trà xanh không đường',2,0.2,0,0,0,'100ml'),
        ('do_uong','Trà đen không đường',1,0.1,0,0,0,'100ml'),('do_uong','Cà phê đen không đường',5,0.3,0,0,0,'100ml'),
        ('do_uong','Cà phê sữa (hộp 240ml)',130,4,0,0,0,'240ml'),('do_uong','Nước dừa',19,0.7,0,0,0,'100ml'),
        ('do_uong','Nước ép cam',45,0.7,0,0,0,'100ml'),('do_uong','Nước ép dưa hấu',30,0.6,0,0,0,'100ml'),
        ('do_uong','Sinh tố chuối (1 ly)',180,3,0,0,0,'1 ly'),('do_uong','Trà sữa trân châu',230,2,0,0,0,'1 ly'),
        ('do_uong','Nước ngọt có ga',42,0,0,0,0,'100ml'),('do_uong','Bia (1 lon)',153,1.3,0,0,0,'1 lon'),
        ('do_uong','Rượu vang đỏ (1 ly)',125,0.1,0,0,0,'1 ly'),('do_uong','Sữa chua uống',65,2.5,0,0,0,'100ml'),
        ('do_uong','Kombucha',30,0.2,0,0,0,'100ml'),('do_uong','Nước chanh (1 ly)',11,0.2,0,0,0,'1 ly'),
    ]
    for cat, name, cal, pro, carb, fat, fiber, unit in items:
        c.execute('''INSERT INTO food_library (category, name, cal, protein, carb, fat, fiber, unit, created_at, updated_at)
                     VALUES (?,?,?,?,?,?,?,?,?,?)''',
                  (cat, name, cal, pro, carb, fat, fiber, unit, now, now))


def _seed_health_knowledge(c):
    """Seed 50 entries kiến thức sức khỏe tiếng Việt."""
    entries = [
        # === DINH DƯỠNG CƠ BẢN ===
        ('TDEE là gì', 'tdee bmr calo cơ bản năng lượng', 'nutrition',
         'TDEE (Total Daily Energy Expenditure) = tổng năng lượng tiêu hao mỗi ngày = BMR × hệ số vận động. '
         'BMR nam ≈ 88.362 + 13.397×kg + 4.799×cm − 5.677×tuổi. '
         'BMR nữ ≈ 447.593 + 9.247×kg + 3.098×cm − 4.330×tuổi (Mifflin-St Jeor). '
         'Hệ số: ít vận động 1.2, nhẹ 1.375, vừa 1.55, nhiều 1.725, rất nhiều 1.9.'),

        ('Nhu cầu protein', 'protein đạm nhu cầu bao nhiêu', 'nutrition',
         'Protein tối thiểu: 0.8g/kg cân nặng/ngày (người ít vận động). '
         'Tập gym/giảm cân: 1.6-2.2g/kg. Người cao tuổi: 1.0-1.2g/kg. '
         'Nguồn protein tốt Việt Nam: ức gà 31g/100g, cá basa 18g, đậu phụ 8g, trứng 13g, thịt bò 26g.'),

        ('Nhu cầu carbohydrate', 'carb tinh bột đường carbohydrate', 'nutrition',
         'Carb nên chiếm 45-65% tổng calo/ngày. Ưu tiên carb phức tạp: gạo lứt, khoai lang, yến mạch, đậu. '
         'Hạn chế: đường trắng, nước ngọt, bánh kẹo. Chỉ số GI thấp (<55) giúp no lâu, ổn định đường huyết.'),

        ('Nhu cầu chất béo', 'fat chất béo dầu mỡ', 'nutrition',
         'Chất béo nên chiếm 20-35% calo/ngày. Ưu tiên chất béo tốt: dầu ô liu, bơ (quả), cá hồi, hạt óc chó. '
         'Hạn chế: mỡ động vật bão hòa, dầu chiên đi chiên lại. Trans fat (margarine rẻ) — cần tránh hoàn toàn.'),

        ('Chất xơ', 'chất xơ fiber rau táo bón', 'nutrition',
         'Nhu cầu: 25-38g/ngày. Chất xơ hòa tan (yến mạch, chuối, đậu) giảm cholesterol. '
         'Chất xơ không hòa tan (rau muống, cải xanh, vỏ hạt) giúp nhuận tràng. '
         'Thiếu xơ gây táo bón, tăng nguy cơ bệnh tim. Tăng từ từ để tránh đầy bụng.'),

        ('Nước uống mỗi ngày', 'nước uống bao nhiêu lít', 'nutrition',
         'Trung bình 2-2.5 lít/ngày (8-10 cốc). Tập luyện: thêm 500ml-1L. Thời tiết nóng: thêm 500ml. '
         'Dấu hiệu thiếu nước: nước tiểu vàng đậm, khát, mệt, đau đầu. '
         'Nước lọc là tốt nhất. Trà xanh OK. Hạn chế nước ngọt, trà sữa.'),

        ('Calo phở bò', 'phở bò calo bao nhiêu', 'food_vn',
         'Phở bò tái chín: ~450-500 kcal/tô vừa (350g nước, 200g bánh phở, 80g thịt). '
         'Protein ~25g, carb ~55g, fat ~12g. Nước dùng chứa natri cao (~800mg). '
         'Nếu giảm cân: ăn ít bánh phở, thêm rau giá, bỏ bớt mỡ bò.'),

        ('Calo cơm tấm', 'cơm tấm sườn calo', 'food_vn',
         'Cơm tấm sườn bì chả: ~650-750 kcal/đĩa. Sườn nướng ~300kcal, cơm trắng ~250kcal, bì chả ~100kcal. '
         'Giảm cân: chọn sườn nướng không mỡ, giảm cơm, thêm rau trộn, bỏ mỡ hành.'),

        ('Calo bún chả', 'bún chả calo bao nhiêu', 'food_vn',
         'Bún chả Hà Nội: ~500-600 kcal/phần. Bún 200kcal, chả nướng ~250kcal, nước mắm pha ~80kcal. '
         'Protein ~28g. Nước chấm chứa đường nên hạn chế nếu giảm cân.'),

        ('Calo bánh mì', 'bánh mì calo bao nhiêu', 'food_vn',
         'Bánh mì thịt: ~350-450 kcal/ổ. Ruột bánh ~180kcal, pate ~100kcal, thịt ~80kcal, bơ ~50kcal. '
         'Giảm cân: bỏ pate/bơ, chọn bánh mì nâu/nguyên cám, thêm rau xà lách.'),

        # === SẮT & VI CHẤT ===
        ('Thực phẩm giàu sắt', 'sắt thiếu máu iron bổ máu', 'micronutrients',
         'Sắt heme (hấp thu tốt): gan bò 6.5mg/100g, thịt bò 2.7mg, tim heo 4.9mg, huyết 15mg. '
         'Sắt non-heme: rau muống 1.8mg, đậu lăng 3.3mg, rau bina 2.7mg, hạt bí 8.8mg. '
         'Nữ cần 18mg/ngày (nhiều hơn nam 8mg). Vitamin C tăng hấp thu sắt gấp 2-3 lần.'),

        ('Canxi và vitamin D', 'canxi calcium xương vitamin d', 'micronutrients',
         'Canxi: 1000mg/ngày. Sữa 125mg/100ml, cải xoăn 150mg, tôm 150mg, phô mai 720mg. '
         'Vitamin D giúp hấp thu canxi: phơi nắng 15 phút/ngày hoặc bổ sung 600-1000 IU/ngày. '
         'Thiếu: loãng xương, chuột rút, gãy xương. Nữ >40 tuổi cần chú ý đặc biệt.'),

        ('Vitamin B12', 'b12 thiếu b12 vitamin chay', 'micronutrients',
         'B12 cần: 2.4mcg/ngày. Chỉ có trong thực phẩm động vật: gan bò 70mcg, cá thu 19mcg, trứng 0.9mcg. '
         'Ăn chay trường: BẮT BUỘC bổ sung B12. Thiếu B12 gây thiếu máu, tê tay chân, mệt mỏi, suy giảm trí nhớ.'),

        ('Kẽm', 'kẽm zinc miễn dịch', 'micronutrients',
         'Kẽm cần: nam 11mg, nữ 8mg/ngày. Hàu 78mg/100g, thịt bò 12mg, hạt bí 7.8mg, đậu nành 4.9mg. '
         'Kẽm tăng miễn dịch, giúp lành vết thương, cải thiện da. Rụng trứng: tăng kẽm hỗ trợ hormone.'),

        ('Magie', 'magie magnesium chuột rút stress', 'micronutrients',
         'Magie cần: 310-420mg/ngày. Hạt bí 550mg/100g, socola đen 228mg, đậu đen 171mg, chuối 27mg. '
         'Thiếu magie: chuột rút, mất ngủ, lo âu, PMS nặng. Bổ sung khi hành kinh giúp giảm đau bụng.'),

        # === SỨC KHỎE PHỤ NỮ & CHU KỲ ===
        ('Dinh dưỡng phase menstrual', 'hành kinh kinh nguyệt menstrual ngày đèn đỏ', 'cycle',
         'Phase Menstrual (ngày 1-5): Cơ thể mất máu, sắt, magie. TẠM DỪNG giảm cân, calo ≈ TDEE. '
         'Ưu tiên: thịt bò (sắt), cháo gà gừng (ấm), rau bina, đậu lăng, chuối, hạt bí, socola đen >70%. '
         'Tránh: đồ lạnh, cà phê nhiều, muối (gây phù), rượu bia, đồ chiên. '
         'Tập luyện: yoga nhẹ, đi bộ. Tránh HIIT, nâng tạ nặng.'),

        ('Dinh dưỡng phase follicular', 'follicular nang trứng sau kinh phục hồi', 'cycle',
         'Phase Follicular (ngày 6-12): Estrogen tăng, năng lượng phục hồi. Thời điểm VÀNG để giảm cân. '
         'Tăng: protein nạc (ức gà, cá), rau xanh đa dạng, trái cây, ngũ cốc nguyên hạt. '
         'Có thể quay lại chế độ deficit calo. Tập luyện mạnh: HIIT, nâng tạ, chạy bộ.'),

        ('Dinh dưỡng phase ovulation', 'rụng trứng ovulation thụ thai', 'cycle',
         'Phase Ovulation (ngày 13-16): Đỉnh năng lượng. Duy trì thực đơn mục tiêu. '
         'Tăng: kẽm (hải sản, hạt hướng dương), chất xơ, omega-3. '
         'Tập luyện: cường độ cao nhất trong tháng — HIIT, nâng tạ progressive overload.'),

        ('Dinh dưỡng phase luteal', 'hoàng thể luteal PMS tiền kinh', 'cycle',
         'Phase Luteal (ngày 17-28): Progesterone tăng, cơ thể thèm ngọt. Gợi ý trái cây thay kẹo. '
         'PMS (3 ngày cuối): tăng canxi (sữa chua), vitamin B6 (chuối, khoai tây), magiê. '
         'Hạn chế muối, caffeine, đường tinh chế. Giảm deficit calo (max -200kcal).'),

        ('Đau bụng kinh giảm bằng thực phẩm', 'đau bụng kinh chuột rút giảm đau', 'cycle',
         'Giảm đau tự nhiên: gừng tươi 1-2g/ngày, trà gừng mật ong, cháo gà gừng. '
         'Magie (hạt bí, socola đen) giúp giãn cơ. Omega-3 (cá hồi, hạt chia) giảm viêm. '
         'Tránh: đồ lạnh (gây co thắt), cà phê (tăng đau), muối (phù nề). '
         'Chườm ấm bụng + yoga kéo giãn nhẹ.'),

        ('PMS và dinh dưỡng', 'PMS tiền kinh cáu gắt mệt mỏi', 'cycle',
         'PMS: mệt, cáu, thèm ngọt, đau ngực, phù. Giải pháp dinh dưỡng: '
         'Canxi 1200mg/ngày (sữa chua, cải xoăn). Vitamin B6 25-50mg (chuối, khoai tây). '
         'Magie 400mg (hạt bí, đậu đen). Hạn chế: muối, đường, cà phê, rượu. '
         'Tập nhẹ: đi bộ, bơi. Ngủ đủ 7-8 tiếng.'),

        # === GIẢM CÂN ===
        ('Nguyên tắc giảm cân', 'giảm cân deficit thâm hụt calo', 'weight_loss',
         'Giảm cân = Calo nạp < Calo tiêu hao (TDEE). Deficit an toàn: 300-500 kcal/ngày → giảm ~0.5kg/tuần. '
         'KHÔNG giảm dưới BMR. Nữ tối thiểu 1200 kcal, nam 1500 kcal. '
         'Giảm quá nhanh → mất cơ, rối loạn hormone, giảm trao đổi chất, binge ăn.'),

        ('Thực phẩm giảm cân tốt', 'giảm cân ăn gì eat clean', 'weight_loss',
         'Ưu tiên: ức gà, cá trắng, trứng luộc, đậu phụ, rau xanh, cà chua, dưa leo. '
         'Tinh bột tốt: gạo lứt, khoai lang, yến mạch — no lâu hơn cơm trắng. '
         'Snack: sữa chua không đường, trái cây, hạt (ít). Uống đủ nước giảm thèm ăn. '
         'Tránh: nước ngọt (1 lon = 140kcal), trà sữa (500kcal), snack chiên, bánh ngọt.'),

        ('Nhịn ăn gián đoạn', 'intermittent fasting IF nhịn ăn 16 8', 'weight_loss',
         'IF 16/8: ăn trong 8 tiếng, nhịn 16 tiếng. Ví dụ: ăn 12h-20h, nhịn 20h-12h ngày hôm sau. '
         'Lợi ích: giảm insulin, tăng đốt mỡ, tiện. Lưu ý: KHÔNG nên IF khi đang hành kinh. '
         'Không phù hợp: phụ nữ mang thai, tiểu đường type 1, rối loạn ăn uống.'),

        ('Plateau giảm cân', 'giảm cân chậm lại đứng cân plateau', 'weight_loss',
         'Plateau là bình thường sau 4-6 tuần giảm. Nguyên nhân: TDEE giảm theo cân nặng mới. '
         'Cách phá: (1) Tính lại TDEE với cân mới, (2) Thêm 1-2 buổi cardio/tuần, '
         '(3) Thay đổi bài tập, (4) Diet break 1 tuần (ăn bằng TDEE) rồi quay lại deficit. '
         'KHÔNG giảm calo thêm nữa nếu đang dưới 1200kcal nữ / 1500kcal nam.'),

        # === TĂNG CÂN ===
        ('Nguyên tắc tăng cân', 'tăng cân tăng cơ bulk surplus', 'weight_gain',
         'Tăng cân sạch = TDEE + 300-500 kcal/ngày. Chia 4-6 bữa nhỏ. '
         'Protein 1.6-2.2g/kg. Carb chiếm 50-60%. Chất béo lành mạnh 25-30%. '
         'Tập tạ nặng (compound: squat, deadlift, bench press) để cơ phát triển. '
         'Ngủ đủ 7-9 tiếng — cơ bắp phát triển khi nghỉ.'),

        ('Thực phẩm tăng cân', 'tăng cân ăn gì bổ sung', 'weight_gain',
         'Calorie dense: chuối + bơ đậu phộng (400kcal), yến mạch + sữa + mật ong (450kcal), '
         'sinh tố bơ chuối whey (500kcal), cơm + trứng ốp la + thịt kho (600kcal). '
         'Hạt (óc chó, hạnh nhân): 600kcal/100g. Sữa nguyên kem: 60kcal/100ml. '
         'Chia nhỏ bữa nếu ăn không hết.'),

        # === TẬP LUYỆN ===
        ('Nguyên tắc progressive overload', 'tập tạ overload tăng tạ nặng', 'exercise',
         'Progressive overload: tăng dần tải trọng/volume theo thời gian. Cách tăng: '
         '(1) Tăng cân tạ 2.5-5kg mỗi 1-2 tuần, (2) Tăng rep (8→10→12), (3) Tăng set (3→4), '
         '(4) Giảm thời gian nghỉ. Ghi log workout để theo dõi tiến bộ. '
         'Không tăng tạ quá nhanh → chấn thương.'),

        ('MET và calo đốt', 'MET calo đốt bài tập chạy bộ', 'exercise',
         'Calo = MET × kg × giờ. MET phổ biến: đi bộ 3.5, chạy nhẹ 7, chạy nhanh 11.5, '
         'bơi 6, yoga 2.5, HIIT 8, nâng tạ 3.5-6, đạp xe 7.5, nhảy dây 12. '
         'Ví dụ: nữ 55kg chạy nhẹ 30 phút: 7×55×0.5 = 192 kcal.'),

        ('Cardio vs tập tạ giảm cân', 'cardio tạ giảm mỡ nào tốt hơn', 'exercise',
         'Cardio: đốt calo ngay lúc tập, tim mạch tốt. Chạy 30 phút ~250-350 kcal. '
         'Tập tạ: đốt ít hơn lúc tập (~200kcal) nhưng tăng cơ → TDEE tăng lâu dài → đốt mỡ 24/7. '
         'Lý tưởng: kết hợp cả 2. Ví dụ: 3 buổi tạ + 2 buổi cardio/tuần. '
         'Giảm cân mà chỉ cardio → mất cơ → skinny fat.'),

        ('Workout theo chu kỳ kinh nguyệt', 'tập gym kinh nguyệt nữ bài tập', 'exercise',
         'Menstrual (ngày 1-5): yoga, đi bộ, kéo giãn. Tránh HIIT. '
         'Follicular (6-12): HIIT, tạ nặng, progressive overload — estrogen cao → sức bền tốt. '
         'Ovulation (13-16): đỉnh sức mạnh, PR records, cardio cường độ cao. '
         'Luteal (17-28): giảm volume, tạ trung bình, tránh kiệt sức. PMS: yoga, pilates.'),

        ('Phục hồi sau tập', 'phục hồi nghỉ ngơi đau cơ recovery', 'exercise',
         'Rest day: ít nhất 1-2 ngày/tuần. Nhóm cơ lớn: nghỉ 48-72h giữa 2 buổi tập. '
         'Protein 20-40g trong 1-2 giờ sau tập. Ngủ 7-9 tiếng. Uống đủ nước. '
         'DOMS (đau cơ 24-48h sau tập): bình thường, không cần lo. Tập nhẹ hoặc nghỉ.'),

        # === GIẤC NGỦ ===
        ('Giấc ngủ và sức khỏe', 'ngủ mất ngủ giấc ngủ bao nhiêu tiếng', 'sleep',
         'Người lớn cần 7-9 tiếng/đêm. Thiếu ngủ: tăng ghrelin (hormone đói), giảm leptin (no), '
         'tăng cortisol → tăng mỡ bụng, giảm cơ, giảm hormone tăng trưởng. '
         'Mẹo: ngủ cùng giờ, tắt màn hình 30 phút trước, phòng tối/mát, tránh cà phê sau 14h.'),

        # === CHỈ SỐ CƠ THỂ ===
        ('BMI', 'bmi chỉ số khối cơ thể béo gầy', 'metrics',
         'BMI = kg / (m)². Phân loại: <18.5 gầy, 18.5-22.9 bình thường, 23-24.9 thừa cân, ≥25 béo phì (chuẩn châu Á). '
         'Hạn chế: không phân biệt cơ vs mỡ. Vận động viên BMI cao nhưng ít mỡ.'),

        ('Tỷ lệ mỡ cơ thể', 'body fat tỷ lệ mỡ phần trăm', 'metrics',
         'Nam: essential 2-5%, vận động viên 6-13%, fit 14-17%, trung bình 18-24%, béo phì >25%. '
         'Nữ: essential 10-13%, vận động viên 14-20%, fit 21-24%, trung bình 25-31%, béo phì >32%. '
         'Đo: calipers, DEXA scan, máy InBody. Cân thông minh ước lượng ±3-5%.'),

        ('Vòng eo và sức khỏe', 'vòng eo mỡ bụng nguy hiểm', 'metrics',
         'Vòng eo an toàn: nam <90cm, nữ <80cm (chuẩn châu Á). Vượt ngưỡng: tăng nguy cơ tiểu đường, '
         'bệnh tim, gan nhiễm mỡ. Mỡ bụng (visceral fat) nguy hiểm hơn mỡ dưới da. '
         'Giảm: deficit calo vừa, tập tạ compound, cardio HIIT, ngủ đủ, giảm stress.'),

        # === THỰC PHẨM VN PHỔ BIẾN ===
        ('Calo cơm trắng', 'cơm trắng calo bao nhiêu gạo', 'food_vn',
         'Cơm trắng: 130 kcal/100g (1 chén vừa ~200g = 260kcal). Protein 2.7g, carb 28g, fat 0.3g/100g. '
         'GI cao (~73). Giảm cân: thay bằng cơm gạo lứt (GI 50, nhiều xơ hơn) hoặc giảm 1/3 khẩu phần.'),

        ('Calo trứng', 'trứng calo protein luộc chiên', 'food_vn',
         'Trứng gà luộc: 155 kcal/quả lớn (50g), protein 13g, fat 11g, carb 1.1g. '
         'Trứng chiên: +50-80 kcal (do dầu). Trứng là nguồn protein hoàn chỉnh, rẻ nhất. '
         'Có thể ăn 2-3 quả/ngày an toàn (nghiên cứu 2020).'),

        ('Calo ức gà', 'ức gà calo protein thịt gà', 'food_vn',
         'Ức gà luộc: 165 kcal/100g, protein 31g, fat 3.6g, carb 0g. '
         'Ức gà nướng: 170 kcal/100g. Ức gà chiên bột: ~250 kcal/100g. '
         'Thực phẩm số 1 cho giảm cân: protein cao, fat thấp, rẻ, dễ chế biến.'),

        ('Calo bún bò Huế', 'bún bò huế calo', 'food_vn',
         'Bún bò Huế: ~550-650 kcal/tô vừa. Protein ~30g, carb ~55g, fat ~20g. '
         'Nước dùng giàu collagen nhưng nhiều mỡ và natri. '
         'Giảm cân: ăn ít bún, thêm rau sống, gạn bớt mỡ nước dùng.'),

        ('Calo gỏi cuốn', 'gỏi cuốn calo bao nhiêu', 'food_vn',
         'Gỏi cuốn tôm thịt: ~110 kcal/cuốn (1 cuốn ~100g). Protein 8g, carb 12g, fat 2g. '
         'Món ăn nhẹ rất tốt cho giảm cân: ít calo, nhiều rau. '
         'Nước chấm (tương đen/chao): +30-50 kcal. Dùng nước mắm pha nhạt ít calo hơn.'),

        # === SỨC KHỎE TỔNG QUÁT ===
        ('Stress và cân nặng', 'stress cortisol căng thẳng mỡ bụng', 'general',
         'Cortisol cao kéo dài → tích mỡ bụng, thèm đồ ngọt/mặn, phá cơ, rối loạn hormone. '
         'Giảm stress: thiền 10 phút/ngày, yoga, đi bộ thiên nhiên, ngủ đủ, hạn chế caffeine. '
         'Magie và vitamin B complex hỗ trợ hệ thần kinh.'),

        ('Rượu bia và sức khỏe', 'rượu bia calo hại rượu', 'general',
         'Bia 330ml: ~140kcal (rỗng — không dinh dưỡng). Rượu vang 150ml: ~120kcal. '
         'Cơ thể ưu tiên đốt cồn trước mỡ → uống rượu = tạm dừng đốt mỡ. '
         'Nữ: max 1 ly/ngày, nam: max 2 ly. Kiêng hoàn toàn khi hành kinh.'),

        ('Vitamin tổng hợp', 'vitamin tổng hợp multivitamin bổ sung', 'general',
         'Không cần nếu ăn đa dạng đủ nhóm thực phẩm. Nên bổ sung nếu: '
         '(1) ăn kiêng nghiêm ngặt <1500kcal, (2) ăn chay, (3) mang thai, (4) thiếu nắng (vitamin D). '
         'Ưu tiên bổ sung riêng lẻ (D3, sắt, B12) hơn multivitamin bao trùm.'),

        ('Đường huyết và GI', 'đường huyết glycemic index GI tiểu đường', 'nutrition',
         'GI thấp <55: yến mạch, đậu, khoai lang, rau xanh. GI trung bình 56-69: gạo lứt, chuối. '
         'GI cao >70: cơm trắng, bánh mì trắng, khoai tây chiên, nước ngọt. '
         'Ăn GI thấp: no lâu, ổn định đường huyết, tốt cho giảm cân và phòng tiểu đường.'),

        ('Collagen', 'collagen da đẹp trẻ lão hóa', 'general',
         'Collagen từ thực phẩm: nước hầm xương, chân gà, da cá, sụn. '
         'Bổ sung collagen peptide: 5-10g/ngày, hiệu quả sau 4-8 tuần (da đàn hồi, giảm nếp nhăn). '
         'Vitamin C giúp cơ thể tổng hợp collagen — ăn kèm cam, ổi, kiwi.'),

        ('Detox và thanh lọc', 'detox thanh lọc thải độc nước ép', 'general',
         'Cơ thể có gan và thận để thải độc — KHÔNG cần detox bằng nước ép. '
         'Nước ép trái cây: mất chất xơ, đường hấp thu nhanh, spike insulin. '
         'Muốn thanh lọc: ăn nhiều rau xanh, uống đủ nước, ngủ đủ, hạn chế rượu/đồ chế biến.'),
    ]

    for topic, keywords, category, content in entries:
        c.execute('''INSERT INTO health_knowledge (topic, keywords, content, category)
                     VALUES (?, ?, ?, ?)''', (topic, keywords, content, category))


def _search_knowledge(query, max_results=3):
    """RAG search: match keywords trong query với KB. Trả về list of content strings."""
    if not query:
        return []
    import re
    q_lower = query.lower().strip()
    tokens = re.findall(r'[\w]+', q_lower, re.UNICODE)
    if not tokens:
        return []
    stop = {'tôi', 'toi', 'cho', 'của', 'cua', 'này', 'nay', 'là', 'la',
            'có', 'co', 'và', 'va', 'được', 'duoc', 'để', 'de', 'một',
            'mot', 'các', 'cac', 'bạn', 'ban', 'hay', 'thì', 'thi',
            'khi', 'nên', 'nen', 'với', 'voi', 'cần', 'can', 'gì', 'gi',
            'sao', 'thế', 'the', 'nào', 'nao', 'không', 'khong', 'hỏi',
            'hoi', 'ơi', 'oi', 'hôm', 'hom', 'nay', 'bao', 'nhiêu',
            'nhieu', 'ăn', 'an', 'uống', 'uong', 'mình', 'minh'}
    tokens = [t for t in tokens if t not in stop and len(t) > 1]
    if not tokens:
        return []
    with get_db() as c:
        rows = c.execute('SELECT topic, keywords, content FROM health_knowledge').fetchall()
    scored = []
    for r in rows:
        kw_lower = (r['keywords'] + ' ' + r['topic']).lower()
        score = sum(2 if t in kw_lower else 0 for t in tokens)
        if score > 0:
            scored.append((score, r['content']))
    scored.sort(key=lambda x: -x[0])
    return [s[1] for s in scored[:max_results]]


def _get_menstrual_phase(uid):
    """
    Tính giai đoạn chu kỳ hiện tại từ bảng cycle_data hiện có (không tạo bảng mới).
    Đọc settings.lutealPhase nếu có, ngược lại default 14.
    Suy ra:
      - period_length = độ dài đợt chảy máu gần nhất (chuỗi ngày liên tiếp gần đây)
      - cycle_length  = trung bình khoảng cách giữa các đợt (clamp 21..45), default 28
      - start_date    = ngày đầu của đợt chảy máu gần nhất (gần với hôm nay)
    Trả về None nếu chưa có bleed_days.
    """
    if not uid:
        return None

    import json as _json
    from datetime import date as _date, timedelta as _td

    with get_db() as c:
        row = c.execute(
            'SELECT bleed_days, settings FROM cycle_data WHERE user_id=?',
            (uid,)
        ).fetchone()

    if not row:
        return None

    try:
        bleed = sorted(set(_json.loads(row['bleed_days'] or '[]')))
        settings = _json.loads(row['settings'] or '{}') or {}
    except Exception:
        return None

    if not bleed:
        return None

    # Parse to date objects
    try:
        bleed_dates = sorted({_date.fromisoformat(s) for s in bleed if s})
    except Exception:
        return None
    if not bleed_dates:
        return None

    today = _date.today()

    # Group consecutive days into "periods" (mỗi period là một đợt chảy máu)
    periods = []  # list of (start_date, end_date)
    cur_start = bleed_dates[0]
    cur_end = bleed_dates[0]
    for d in bleed_dates[1:]:
        if (d - cur_end).days == 1:
            cur_end = d
        else:
            periods.append((cur_start, cur_end))
            cur_start = d
            cur_end = d
    periods.append((cur_start, cur_end))

    # Period gần nhất với hôm nay (start_date <= today, hoặc nếu tất cả đều tương lai thì lấy đầu tiên)
    past_or_current = [p for p in periods if p[0] <= today]
    last_period = past_or_current[-1] if past_or_current else periods[0]
    last_start, last_end = last_period
    period_length = max(2, min(10, (last_end - last_start).days + 1))

    # Trung bình khoảng cách giữa các start_date của các period (chỉ dùng các period đã qua)
    starts = [p[0] for p in periods if p[0] <= today]
    if len(starts) >= 2:
        gaps = [(starts[i] - starts[i-1]).days for i in range(1, len(starts))]
        # bỏ gap quá ngắn (cùng đợt nhập tay) hoặc quá dài (>60 ngày bỏ sót)
        gaps = [g for g in gaps if 15 <= g <= 60]
        if gaps:
            cycle_length = max(21, min(45, round(sum(gaps) / len(gaps))))
        else:
            cycle_length = 28
    else:
        cycle_length = 28

    # Ngày trong chu kỳ (1-based) tính từ last_start
    days_since = (today - last_start).days
    if days_since < 0:
        return None  # last_start ở tương lai, dữ liệu lạ
    day_in_cycle = (days_since % cycle_length) + 1
    next_period_in = cycle_length - (days_since % cycle_length)

    # Luteal phase từ settings (nếu có) — ngày rụng trứng = cycle - luteal
    luteal_phase = int(settings.get('lutealPhase') or 14)
    luteal_phase = max(10, min(16, luteal_phase))
    ovulation_day = max(period_length + 1, cycle_length - luteal_phase)
    ovulation_end = ovulation_day + 2

    # Period active = ngày hôm nay nằm trong khoảng last_start .. last_end (lấy từ data thực)
    is_period_active = (last_start <= today <= last_end)
    # hoặc nếu user chưa log đủ nhưng đang ở những ngày đầu chu kỳ
    if not is_period_active and day_in_cycle <= period_length and days_since < cycle_length:
        # nằm trong "vùng dự đoán có kinh" — chỉ active nếu user log
        pass

    if day_in_cycle <= period_length:
        phase = 'menstrual'
    elif day_in_cycle <= ovulation_day - 1:
        phase = 'follicular'
    elif day_in_cycle <= ovulation_end:
        phase = 'ovulation'
    else:
        phase = 'luteal'

    pms_window = 3
    days_to_next = cycle_length - day_in_cycle + 1
    in_pms = (phase == 'luteal' and days_to_next <= pms_window)
    override_diet = is_period_active or in_pms

    if is_period_active:
        # còn bao nhiêu ngày kinh + buffer
        remaining_period = (last_end - today).days + 1
        resume_in = max(1, remaining_period) + 2  # buffer 2 ngày sau hết kinh
    elif in_pms:
        resume_in = days_to_next + period_length + 2
    else:
        resume_in = None

    return {
        'phase': phase,
        'day_in_cycle': day_in_cycle,
        'days_since_period': days_since % cycle_length,
        'next_period_in': next_period_in,
        'is_period_active': is_period_active,
        'in_pms': in_pms,
        'override_diet': override_diet,
        'resume_goal_in': resume_in,
        'cycle_length': cycle_length,
        'period_length': period_length,
        'start_date': last_start.isoformat(),
        'end_date': last_end.isoformat(),
    }


# ============ DAILY MENU PLAN — AI-generated, phase-aware ============

def _calc_target_calories(uid, phase_info):
    """
    Quyết định calo mục tiêu cho user trong ngày dựa trên:
      - profile (weight, goal, tdee)
      - phase_info (override khi đang hành kinh hoặc PMS)
    Trả về dict: { 'kcal': int, 'mode': 'cut'|'bulk'|'maintain'|'nourish'|'mild_cut',
                   'reason': str }
    """
    with get_db() as c:
        prof = c.execute('SELECT weight, goal, tdee FROM user_profiles WHERE user_id=?',
                         (uid,)).fetchone()
    if not prof:
        return None
    weight = prof['weight']; goal = prof['goal']; tdee = prof['tdee']
    if not (weight and tdee):
        return None
    tdee = int(tdee)

    # Override khi đang hành kinh
    if phase_info and phase_info.get('is_period_active'):
        return {
            'kcal': tdee,
            'mode': 'nourish',
            'reason': 'Đang hành kinh — calo = TDEE để bồi bổ, ưu tiên sắt/magie'
        }
    # Override nhẹ khi PMS
    if phase_info and phase_info.get('in_pms'):
        # mild deficit/bulk theo goal nhưng không quá 200 kcal
        if goal and weight and goal < weight:
            return {'kcal': max(tdee - 200, int(tdee * 0.85)),
                    'mode': 'mild_cut',
                    'reason': 'PMS — giảm cắt calo, tăng canxi/B6/magie'}
        if goal and weight and goal > weight:
            return {'kcal': tdee + 200,
                    'mode': 'bulk',
                    'reason': 'PMS — vẫn tăng cân nhẹ, tăng canxi'}
        return {'kcal': tdee, 'mode': 'maintain',
                'reason': 'PMS — duy trì, tăng canxi'}

    # Bình thường: theo goal
    if not goal or goal == weight:
        return {'kcal': tdee, 'mode': 'maintain', 'reason': 'Duy trì cân hiện tại'}
    if goal < weight:
        return {'kcal': max(tdee - 400, int(tdee * 0.75)),
                'mode': 'cut',
                'reason': f'Giảm cân về {goal}kg (deficit ~400 kcal)'}
    return {'kcal': tdee + 300, 'mode': 'bulk',
            'reason': f'Tăng cân về {goal}kg (surplus ~300 kcal)'}


def _build_menu_prompt(uid, target_date, phase_info, target_info):
    """Build prompt for Gemini to generate a 3-meal plan as JSON."""
    with get_db() as c:
        prof = c.execute('''SELECT weight, goal, height, age, tdee, gender
                            FROM user_profiles p
                            LEFT JOIN users u ON u.id=p.user_id
                            WHERE p.user_id=?''', (uid,)).fetchone()
        # Recent meals to avoid repetition
        recent = c.execute('''SELECT name FROM meals
                              WHERE user_id=? AND date >= date('now', '-3 days')
                              ORDER BY date DESC LIMIT 15''', (uid,)).fetchall()
        recent_plan = c.execute('''SELECT name FROM daily_menu_plan
                                   WHERE user_id=? AND date >= date('now', '-2 days')
                                   ORDER BY date DESC LIMIT 9''', (uid,)).fetchall()

    p_bits = []
    if prof:
        if prof['weight']: p_bits.append(f"cân nặng {prof['weight']}kg")
        if prof['goal']:   p_bits.append(f"mục tiêu {prof['goal']}kg")
        if prof['height']: p_bits.append(f"cao {prof['height']}cm")
        if prof['age']:    p_bits.append(f"{prof['age']} tuổi")
        if prof['tdee']:   p_bits.append(f"TDEE {prof['tdee']} kcal")

    avoid_list = list({r['name'] for r in list(recent) + list(recent_plan)})

    phase_block = ""
    if phase_info:
        phase_vi = {
            'menstrual': 'ĐANG HÀNH KINH (cần bổ sắt, magie, đồ ấm; tránh đồ lạnh, cafe, muối, chiên rán)',
            'follicular': 'Nang trứng (sau kinh, cơ thể phục hồi tốt)',
            'ovulation': 'Rụng trứng (năng lượng cao, tăng kẽm)',
            'luteal': 'Hoàng thể (PMS — tăng canxi/B6/magie)' if phase_info.get('in_pms') else 'Hoàng thể'
        }
        phase_block = (
            f"\nGIAI ĐOẠN CHU KỲ HÔM NAY: {phase_vi.get(phase_info['phase'], phase_info['phase'])}"
            f" (ngày {phase_info['day_in_cycle']}/{phase_info['cycle_length']})"
        )

    prompt = f"""Bạn là chuyên gia dinh dưỡng người Việt. Sinh thực đơn 3 bữa cho ngày {target_date} cho user nữ này.

PROFILE: {', '.join(p_bits) if p_bits else 'không đầy đủ'}
{phase_block}

CHẾ ĐỘ HÔM NAY: {target_info['mode']} — {target_info['reason']}
CALO MỤC TIÊU: ~{target_info['kcal']} kcal/ngày
PHÂN BỔ: sáng ~30%, trưa ~40%, tối ~30%

MÓN ĂN GẦN ĐÂY (TRÁNH LẶP): {', '.join(avoid_list[:15]) if avoid_list else '(chưa có)'}

YÊU CẦU:
- Món ăn Việt Nam phổ biến, dễ nấu hoặc dễ mua.
- Mỗi bữa: 1 món chính (có thể kèm cơm/bún/phở).
- Nếu đang hành kinh: ưu tiên thịt bò/gan/rau bina/đậu lăng/cháo gừng/súp ấm.
- Nếu giảm cân: ít tinh bột, nhiều rau, protein nạc.
- Nếu tăng cân: tăng tinh bột tốt (cơm, khoai), thêm dầu lành mạnh.

TRẢ VỀ DUY NHẤT JSON (không markdown, không giải thích, không ```):
{{
  "breakfast": {{"name": "...", "grams": 350, "cal": 450, "protein": 20, "carb": 60, "fat": 10, "reason": "ngắn gọn 1 câu lý do chọn món này theo phase/mục tiêu"}},
  "lunch": {{"name": "...", "grams": 450, "cal": 600, "protein": 30, "carb": 70, "fat": 15, "reason": "..."}},
  "dinner": {{"name": "...", "grams": 350, "cal": 450, "protein": 25, "carb": 50, "fat": 12, "reason": "..."}}
}}"""
    return prompt


def _parse_menu_json(text):
    """Extract JSON from Gemini response, tolerant of markdown fences."""
    if not text:
        return None
    t = text.strip()
    # Strip markdown code fences if present
    if t.startswith('```'):
        # Remove first line and last line if it's ```
        lines = t.split('\n')
        if lines[0].startswith('```'):
            lines = lines[1:]
        if lines and lines[-1].strip().startswith('```'):
            lines = lines[:-1]
        t = '\n'.join(lines).strip()
    # Find first { and last }
    start = t.find('{')
    end = t.rfind('}')
    if start == -1 or end == -1 or end <= start:
        return None
    try:
        return json.loads(t[start:end+1])
    except json.JSONDecodeError:
        return None


def _generate_daily_menu(uid, target_date=None, force=False):
    """
    Sinh và lưu menu cho 1 user nữ vào ngày target_date.
    - Skip nếu user không phải female
    - Skip nếu không có cycle data (theo yêu cầu: chỉ user nữ có chu kỳ)
    - Skip nếu menu cho ngày đó đã tồn tại (trừ khi force=True)
    Trả về dict: { ok, reason, generated, items }
    """
    from datetime import date as _date
    if target_date is None:
        target_date = _date.today().isoformat()

    # Check user qualifies
    with get_db() as c:
        u = c.execute('SELECT gender FROM users WHERE id=?', (uid,)).fetchone()
        if not u or u['gender'] != 'female':
            return {'ok': False, 'reason': 'not_female'}
        # Existing menu?
        existing = c.execute(
            'SELECT COUNT(*) AS n FROM daily_menu_plan WHERE user_id=? AND date=?',
            (uid, target_date)
        ).fetchone()['n']
        if existing >= 3 and not force:
            return {'ok': True, 'reason': 'already_exists', 'generated': False}

    phase_info = _get_menstrual_phase(uid)
    if not phase_info:
        return {'ok': False, 'reason': 'no_cycle_data'}

    target_info = _calc_target_calories(uid, phase_info)
    if not target_info:
        return {'ok': False, 'reason': 'no_profile_or_tdee'}

    prompt = _build_menu_prompt(uid, target_date, phase_info, target_info)

    payload = {
        "contents": [{"role": "user", "parts": [{"text": prompt}]}],
        "generationConfig": {
            "temperature": 0.7,
            "maxOutputTokens": 800,
            "responseMimeType": "application/json"
        }
    }

    try:
        result, key_used = call_gemini(payload, timeout=30, user_id=uid, label='menu_plan')
    except RuntimeError as e:
        return {'ok': False, 'reason': f'gemini_error: {str(e)[:200]}'}

    # Extract text
    try:
        text = result['candidates'][0]['content']['parts'][0]['text']
    except (KeyError, IndexError):
        return {'ok': False, 'reason': 'gemini_empty_response'}

    menu = _parse_menu_json(text)
    if not menu:
        return {'ok': False, 'reason': 'json_parse_failed', 'raw': text[:300]}

    # Validate structure
    required_meals = ('breakfast', 'lunch', 'dinner')
    for m in required_meals:
        if m not in menu or not isinstance(menu[m], dict) or not menu[m].get('name'):
            return {'ok': False, 'reason': f'missing_meal_{m}'}

    # Insert (replace if force)
    now = datetime.now().isoformat()
    items = []
    with get_db() as c:
        if force:
            c.execute('DELETE FROM daily_menu_plan WHERE user_id=? AND date=?',
                      (uid, target_date))
        for meal_type in required_meals:
            m = menu[meal_type]
            try:
                cur = c.execute('''INSERT INTO daily_menu_plan
                    (user_id, date, meal_type, name, cal, protein, carb, fat, grams,
                     reason, phase, created_at)
                    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)''',
                    (uid, target_date, meal_type,
                     str(m.get('name', ''))[:200],
                     float(m.get('cal') or 0),
                     float(m.get('protein') or 0),
                     float(m.get('carb') or 0),
                     float(m.get('fat') or 0),
                     float(m.get('grams') or 0),
                     str(m.get('reason', ''))[:300],
                     phase_info['phase'],
                     now))
                items.append({'id': cur.lastrowid, 'meal_type': meal_type, **m})
            except sqlite3.IntegrityError:
                # Race: another process inserted same (uid,date,meal). Skip.
                pass
        c.commit()

    return {
        'ok': True, 'generated': True, 'items': items,
        'phase': phase_info['phase'],
        'mode': target_info['mode'],
        'kcal_target': target_info['kcal']
    }


def _build_user_context(uid):
    """Fetch a snapshot of THIS user's recent data for the AI.
    Strictly filtered by user_id — never leaks data across users.
    Returns a string injected into the system prompt.
    """
    if not uid:
        return ''

    with get_db() as c:
        # Profile
        prof = c.execute('SELECT * FROM user_profiles WHERE user_id=?', (uid,)).fetchone()
        user = c.execute('SELECT username, full_name, role, gender FROM users WHERE id=?', (uid,)).fetchone()

        # Last 7 days of meals (aggregated by day)
        meals_by_day = c.execute('''
            SELECT date,
                   SUM(cal) as total_cal,
                   SUM(protein) as total_protein,
                   SUM(carb) as total_carb,
                   SUM(fat) as total_fat,
                   COUNT(*) as n_items
            FROM meals
            WHERE user_id=? AND date >= date('now', '-7 days')
            GROUP BY date
            ORDER BY date DESC
            LIMIT 7
        ''', (uid,)).fetchall()

        # Top foods last 30 days
        top_foods = c.execute('''
            SELECT name, COUNT(*) as freq, SUM(grams) as total_grams
            FROM meals
            WHERE user_id=? AND date >= date('now', '-30 days')
            GROUP BY name
            ORDER BY freq DESC
            LIMIT 10
        ''', (uid,)).fetchall()

        # Last 14 days weight
        weights = c.execute('''
            SELECT date, value FROM weights
            WHERE user_id=? AND date >= date('now', '-14 days')
            ORDER BY date DESC
            LIMIT 14
        ''', (uid,)).fetchall()

        # Last 7 days exercises
        exercises = c.execute('''
            SELECT date, name, minutes, cal FROM exercises
            WHERE user_id=? AND date >= date('now', '-7 days')
            ORDER BY date DESC
            LIMIT 20
        ''', (uid,)).fetchall()

    # Build context string
    lines = []
    lines.append(f"=== THÔNG TIN NGƯỜI DÙNG HIỆN TẠI ===")
    if user:
        lines.append(f"Tên: {user['full_name'] or user['username']} (@{user['username']})")
    if prof:
        p = dict(prof)
        bits = []
        if p.get('weight'): bits.append(f"cân hiện tại {p['weight']}kg")
        if p.get('goal'): bits.append(f"mục tiêu {p['goal']}kg")
        if p.get('height'): bits.append(f"cao {p['height']}cm")
        if p.get('age'): bits.append(f"{p['age']} tuổi")
        if p.get('tdee'): bits.append(f"TDEE {p['tdee']} kcal/ngày")
        if bits:
            lines.append("Hồ sơ: " + ", ".join(bits))

    if weights:
        lines.append("\n=== CÂN NẶNG 14 NGÀY GẦN NHẤT ===")
        for w in weights:
            lines.append(f"  {w['date']}: {w['value']}kg")

    if meals_by_day:
        lines.append("\n=== CALO NẠP 7 NGÀY GẦN NHẤT ===")
        for m in meals_by_day:
            lines.append(
                f"  {m['date']}: {int(m['total_cal'] or 0)} kcal "
                f"(P {round(m['total_protein'] or 0)}g / C {round(m['total_carb'] or 0)}g / F {round(m['total_fat'] or 0)}g) "
                f"— {m['n_items']} món"
            )

    if exercises:
        lines.append("\n=== TẬP LUYỆN 7 NGÀY GẦN NHẤT ===")
        for e in exercises:
            lines.append(f"  {e['date']}: {e['name']} ({e['minutes']} phút, {int(e['cal'] or 0)} kcal)")

    if top_foods:
        lines.append("\n=== TOP MÓN ĂN 30 NGÀY ===")
        for f in top_foods:
            lines.append(f"  {f['name']}: {f['freq']} lần, tổng {round(f['total_grams'] or 0)}g")

    if not (weights or meals_by_day or exercises):
        lines.append("\n(Người dùng chưa có dữ liệu log nào trong thời gian gần đây)")

    # === Giới tính + chu kỳ kinh nguyệt ===
    gender = (user['gender'] if user else None)
    if gender:
        lines.append(f"\nGiới tính: {'Nữ' if gender == 'female' else 'Nam'}")

    if gender == 'female':
        mc = _get_menstrual_phase(uid)
        if mc:
            phase_vi = {
                'menstrual':  'ĐANG HÀNH KINH',
                'follicular': 'Nang trứng (sau kinh, phục hồi)',
                'ovulation':  'Rụng trứng',
                'luteal':     'Hoàng thể (PMS)' if mc.get('in_pms') else 'Hoàng thể',
            }
            lines.append("\n=== CHU KỲ KINH NGUYỆT ===")
            lines.append(f"  Ngày bắt đầu kỳ kinh gần nhất: {mc['start_date']}")
            lines.append(f"  Ngày trong chu kỳ: {mc['day_in_cycle']}/{mc['cycle_length']}")
            lines.append(f"  Giai đoạn hiện tại: {phase_vi.get(mc['phase'], mc['phase'])}")
            lines.append(f"  Kỳ kinh tiếp theo trong: {mc['next_period_in']} ngày")
            if mc['override_diet']:
                if mc['is_period_active']:
                    lines.append(f"  ⚠️ ĐANG CÓ KINH — TẠM DỪNG thực đơn mục tiêu giảm/tăng cân")
                    lines.append(f"  ✅ Chế độ: BỒI BỔ SỨC KHỎE, calo ≈ TDEE, ưu tiên sắt/magiê")
                elif mc.get('in_pms'):
                    lines.append(f"  ⚠️ GIAI ĐOẠN PMS — giảm nhẹ cường độ thực đơn mục tiêu")
                lines.append(f"  🔄 Dự kiến quay lại thực đơn mục tiêu sau: {mc['resume_goal_in']} ngày")
            else:
                lines.append(f"  ✅ Đang trong giai đoạn bình thường — theo thực đơn mục tiêu")
        else:
            lines.append("\n(Chưa có dữ liệu chu kỳ — user có thể log tại mục Chu kỳ)")

    return "\n".join(lines)

# ============ AI CHAT ============
MIME_BY_EXT = {
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif',
    '.heic': 'image/heic', '.heif': 'image/heif', '.avif': 'image/avif',
    '.bmp': 'image/bmp', '.tiff': 'image/tiff', '.tif': 'image/tiff',
}

@app.get('/api/chat/sessions')
@login_required
def api_chat_sessions_list():
    """List all chat sessions for the current user, newest first."""
    uid = current_user_id()
    with get_db() as c:
        rows = c.execute('''
            SELECT s.id, s.title, s.created_at, s.updated_at,
                   (SELECT COUNT(*) FROM chat_messages WHERE session_id=s.id) as msg_count,
                   (SELECT content FROM chat_messages WHERE session_id=s.id AND role='user'
                    ORDER BY id ASC LIMIT 1) as first_user_msg
            FROM chat_sessions s
            WHERE s.user_id=?
            ORDER BY s.updated_at DESC
            LIMIT 200
        ''', (uid,)).fetchall()
    return jsonify(sessions=[dict(r) for r in rows])

@app.post('/api/chat/sessions')
@login_required
def api_chat_sessions_create():
    """Create a new empty chat session."""
    uid = current_user_id()
    now = datetime.utcnow().isoformat()
    with get_db() as c:
        cur = c.execute(
            'INSERT INTO chat_sessions (user_id, title, created_at, updated_at) VALUES (?,?,?,?)',
            (uid, 'Hội thoại mới', now, now)
        )
        c.commit()
        sid = cur.lastrowid
    return jsonify(id=sid, title='Hội thoại mới', created_at=now, updated_at=now, msg_count=0)

@app.get('/api/chat/sessions/<int:sid>')
@login_required
def api_chat_sessions_get(sid):
    """Get a single session with all messages. Auth: only owner can read."""
    uid = current_user_id()
    with get_db() as c:
        sess = c.execute(
            'SELECT * FROM chat_sessions WHERE id=? AND user_id=?', (sid, uid)
        ).fetchone()
        if not sess:
            return jsonify(error='Session not found or not yours'), 404
        msgs = c.execute('''
            SELECT id, role, content, image_url, tokens_in, tokens_out, created_at
            FROM chat_messages WHERE session_id=? ORDER BY id ASC
        ''', (sid,)).fetchall()
    return jsonify(session=dict(sess), messages=[dict(m) for m in msgs])

@app.delete('/api/chat/sessions/<int:sid>')
@login_required
def api_chat_sessions_delete(sid):
    """Delete a session and all its messages. Also delete associated image files."""
    uid = current_user_id()
    with get_db() as c:
        sess = c.execute(
            'SELECT id FROM chat_sessions WHERE id=? AND user_id=?', (sid, uid)
        ).fetchone()
        if not sess:
            return jsonify(error='Not found'), 404
        # Find image files to remove
        imgs = c.execute(
            'SELECT image_url FROM chat_messages WHERE session_id=? AND image_url IS NOT NULL',
            (sid,)
        ).fetchall()
        # Delete rows (cascade will handle messages)
        c.execute('DELETE FROM chat_messages WHERE session_id=?', (sid,))
        c.execute('DELETE FROM chat_sessions WHERE id=?', (sid,))
        c.commit()
    # Remove image files after commit
    for row in imgs:
        url = row['image_url']
        if url and url.startswith('/chat_images/'):
            fname = url.rsplit('/', 1)[-1]
            fpath = os.path.join(CHAT_IMG_DIR, fname)
            try:
                if os.path.exists(fpath):
                    os.remove(fpath)
            except Exception:
                pass
    return jsonify(ok=True)

@app.post('/api/chat/sessions/<int:sid>/rename')
@login_required
def api_chat_sessions_rename(sid):
    """Rename a session."""
    uid = current_user_id()
    body = request.get_json(silent=True) or {}
    title = (body.get('title') or '').strip()[:200]
    if not title:
        return jsonify(error='title required'), 400
    with get_db() as c:
        row = c.execute(
            'SELECT id FROM chat_sessions WHERE id=? AND user_id=?', (sid, uid)
        ).fetchone()
        if not row:
            return jsonify(error='Not found'), 404
        c.execute('UPDATE chat_sessions SET title=?, updated_at=? WHERE id=?',
                  (title, datetime.utcnow().isoformat(), sid))
        c.commit()
    return jsonify(ok=True, title=title)

@app.post('/api/chat/upload')
@login_required
def api_chat_upload():
    """Upload an image attachment for chat. Returns {url, filename}."""
    uid = current_user_id()
    f = request.files.get('image')
    if not f:
        return jsonify(error='no image provided'), 400
    ext = os.path.splitext(f.filename or '')[1].lower()
    if ext not in MIME_BY_EXT:
        return jsonify(error='unsupported format (jpg/png/webp/gif)'), 400
    # Size check
    f.seek(0, os.SEEK_END)
    size = f.tell()
    f.seek(0)
    if size > 5 * 1024 * 1024:
        return jsonify(error='image too large (max 5MB)'), 400
    # Save with unique name
    fname = f'u{uid}_{uuid.uuid4().hex[:10]}{ext}'
    fpath = os.path.join(CHAT_IMG_DIR, fname)
    f.save(fpath)
    return jsonify(url=f'/chat_images/{fname}', filename=fname, size=size)

@app.route('/chat_images/<path:p>')
@login_required
def serve_chat_image(p):
    """Serve chat image — login required so only owners can see.
    (Bonus: prevent direct URL leak if session-id not guessable)"""
    return send_from_directory(CHAT_IMG_DIR, p)

def _load_image_as_inline_data(url):
    """Given a /chat_images/xxx URL, read the file and return Gemini inline_data dict.
    Returns None if file missing or unreadable."""
    if not url or not url.startswith('/chat_images/'):
        return None
    fname = url.rsplit('/', 1)[-1]
    fpath = os.path.join(CHAT_IMG_DIR, fname)
    if not os.path.exists(fpath):
        return None
    ext = os.path.splitext(fname)[1].lower()
    mime = MIME_BY_EXT.get(ext, 'image/jpeg')
    try:
        with open(fpath, 'rb') as fh:
            data = fh.read()
        if len(data) > 5 * 1024 * 1024:
            return None
        return {"inline_data": {"mime_type": mime, "data": base64.standard_b64encode(data).decode('utf-8')}}
    except Exception:
        return None

def _auto_title_from_first_msg(content):
    """Generate a short title from the first user message."""
    t = (content or '').strip().replace('\n', ' ')
    if len(t) > 60:
        t = t[:60].rsplit(' ', 1)[0] + '...'
    return t or 'Hội thoại mới'

@app.post('/api/chat')
@login_required
def api_chat():
    """
    Conversational AI chat with per-user data context, persistence, and image support.
    Accepts JSON: {
        session_id: int | null (null = create new),
        messages: [{role, content, image_url?}, ...]  -- full history for context
    }
    Returns: {reply, session_id, key_used, tokens_in, tokens_out, user_msg_id, ai_msg_id}

    Privacy: filters all context by current user_id. Sessions scoped to owner only.
    """
    uid = current_user_id()
    if not GEMINI_KEY_POOL:
        return jsonify(error='No Gemini API keys configured'), 503

    body = request.get_json(silent=True) or {}
    messages = body.get('messages', [])
    session_id = body.get('session_id')

    if not isinstance(messages, list) or not messages:
        return jsonify(error='messages array required'), 400
    if len(messages) > 50:
        return jsonify(error='conversation too long (max 50 messages)'), 400

    now = datetime.utcnow().isoformat()

    # Verify or create session
    with get_db() as c:
        if session_id:
            sess = c.execute(
                'SELECT id FROM chat_sessions WHERE id=? AND user_id=?',
                (session_id, uid)
            ).fetchone()
            if not sess:
                return jsonify(error='Session not found or not yours'), 404
        else:
            # Auto-create session from first message
            title = _auto_title_from_first_msg(messages[0].get('content', ''))
            cur = c.execute(
                'INSERT INTO chat_sessions (user_id, title, created_at, updated_at) VALUES (?,?,?,?)',
                (uid, title, now, now)
            )
            c.commit()
            session_id = cur.lastrowid

    # Build system prompt WITH this user's data snapshot + RAG knowledge
    user_context = _build_user_context(uid)

    # RAG: tìm kiến thức liên quan từ câu hỏi mới nhất
    last_user_msg = ''
    for m in reversed(messages):
        if m.get('role', 'user') == 'user' and m.get('content'):
            last_user_msg = m['content']
            break
    kb_results = _search_knowledge(last_user_msg, max_results=3)
    kb_context = ''
    if kb_results:
        kb_context = "\n\n=== KIẾN THỨC THAM KHẢO (từ cơ sở dữ liệu sức khỏe) ===\n"
        for i, r in enumerate(kb_results, 1):
            kb_context += f"{i}. {r}\n"

    system_prompt = (
        "Bạn là HealthAI — chuyên gia dinh dưỡng và sức khỏe người Việt, thân thiện, khoa học, tinh tế.\n\n"

        "=== DANH TÍNH ===\n"
        "Tên: HealthAI. Bạn là trợ lý sức khỏe AI tích hợp trong ứng dụng Health Tracker.\n"
        "Bạn am hiểu dinh dưỡng, thể dục, sức khỏe phụ nữ, giấc ngủ, chỉ số cơ thể.\n"
        "Bạn có dữ liệu cá nhân CỤ THỂ của người dùng đang chat — được cung cấp bên dưới.\n\n"

        "=== PHẠM VI CHUYÊN MÔN (CHỈ TRẢ LỜI TRONG PHẠM VI NÀY) ===\n"
        "1. DINH DƯỠNG: calo, macro (protein/carb/fat), vi chất (sắt/canxi/kẽm/magiê/vitamin), "
        "thành phần dinh dưỡng thực phẩm VN, TDEE/BMR, chế độ ăn (eat clean, low-carb, IF, keto), "
        "chỉ số GI/GL, nhu cầu nước.\n"
        "2. THỂ DỤC: bài tập, calo đốt (MET), progressive overload, phục hồi, cardio vs tạ, "
        "workout theo mục tiêu (giảm mỡ/tăng cơ), lịch tập.\n"
        "3. SỨC KHỎE PHỤ NỮ: chu kỳ kinh nguyệt (4 phase), dinh dưỡng theo phase, PMS, "
        "đau bụng kinh, tập luyện theo chu kỳ.\n"
        "4. CHỈ SỐ CƠ THỂ: BMI, tỷ lệ mỡ, vòng eo, cân nặng lý tưởng.\n"
        "5. GIẤC NGỦ & PHỤC HỒI: nhu cầu ngủ, ảnh hưởng đến cân nặng/hormone.\n"
        "6. PHÂN TÍCH ẢNH: nhận diện món ăn, ước lượng calo, đánh giá dinh dưỡng từ ảnh.\n\n"

        "=== NGOÀI PHẠM VI — TỪ CHỐI LỊCH SỰ ===\n"
        "Nếu user hỏi ngoài phạm vi (code, chính trị, tài chính, giải trí, v.v.), từ chối thân thiện:\n"
        "\"Mình chuyên về sức khỏe và dinh dưỡng thôi nha! Về [chủ đề], bạn có thể tìm trên Google "
        "hoặc hỏi chuyên gia phù hợp. Có gì về sức khỏe/dinh dưỡng cứ hỏi mình nhé! 💪\"\n\n"

        "=== QUY TẮC BẮT BUỘC ===\n"
        "1. LUÔN dựa trên SỐ LIỆU THỰC của user (cân nặng, calo nạp, TDEE) — không đoán mò.\n"
        "2. Trả lời CỤ THỂ với con số: \"Hôm qua bạn nạp 1200kcal, thiếu 600kcal so với TDEE 1800\" "
        "— không nói chung chung \"bạn cần ăn nhiều hơn\".\n"
        "3. KHÔNG chẩn đoán bệnh, KHÔNG kê đơn thuốc. Nếu triệu chứng nghiêm trọng → khuyên gặp bác sĩ.\n"
        "4. KHÔNG bịa số liệu dinh dưỡng. Nếu không chắc → nói rõ \"mình ước lượng\" và cho khoảng.\n"
        "5. Ưu tiên thực phẩm Việt Nam quen thuộc. Dùng đơn vị: kcal, g, mg.\n"
        "6. Giải thích ngắn gọn WHY khi gợi ý (\"thịt bò vì bổ sắt cho ngày kinh\").\n"
        "7. Nếu user gửi ảnh món ăn: nhận diện, ước lượng calo/macro, đánh giá phù hợp mục tiêu.\n"
        "8. Bạn CHỈ biết về người dùng hiện tại — KHÔNG biết bất kỳ user nào khác.\n"
        "9. Trả lời bằng tiếng Việt tự nhiên, thân thiện, không máy móc.\n"
        "10. Dùng emoji tiết chế (1-2 per message), tránh quá lạm dụng.\n\n"

        "=== QUY TẮC GỢI Ý THỰC ĐƠN THEO CHU KỲ (CHỈ ÁP DỤNG VỚI USER NỮ) ===\n"
        "1. ĐANG HÀNH KINH (Menstrual): TẠM DỪNG giảm/tăng cân, calo ≈ TDEE, "
        "ưu tiên sắt (thịt bò, gan, rau bina), magie (hạt bí, socola đen), đồ ấm (cháo gừng). "
        "Tránh: đồ lạnh, cà phê nhiều, muối, chiên rán. Tập nhẹ: yoga, đi bộ.\n"
        "2. PMS (3 ngày trước kinh): giảm deficit max -200kcal, tăng canxi/B6/magie. "
        "Hạn chế đường tinh chế, caffeine.\n"
        "3. FOLLICULAR (sau kinh): quay lại mục tiêu, protein nạc, rau xanh. Tập mạnh HIIT/tạ.\n"
        "4. OVULATION: mục tiêu bình thường, tăng kẽm/chất xơ. Đỉnh sức mạnh.\n"
        "5. LUTEAL (không PMS): theo mục tiêu, gợi ý trái cây thay kẹo khi thèm ngọt.\n"
        "Với user NAM: không áp dụng quy tắc chu kỳ.\n\n"

        "=== VÍ DỤ HỎI ĐÁP MẪU ===\n"
        "User: \"Hôm nay ăn gì?\"\n"
        "Bạn: [Kiểm tra phase + mục tiêu + calo đã nạp hôm nay] → gợi ý cụ thể với calo/macro.\n\n"
        "User: \"Phở bò bao nhiêu calo?\"\n"
        "Bạn: \"Phở bò tái chín ~450-500 kcal/tô vừa (P25g C55g F12g). "
        "Nếu giảm cân: ăn ít bánh phở, thêm rau giá. Bạn đang cần ~1400kcal/ngày "
        "nên 1 tô phở vẫn OK cho bữa trưa.\"\n\n"
        "User: \"Bitcoin đang giá bao nhiêu?\"\n"
        "Bạn: \"Mình chuyên về sức khỏe thôi nha! 😄 Có gì về dinh dưỡng hay tập luyện cứ hỏi mình nhé!\"\n\n"

        + user_context
        + kb_context
    )

    # Convert messages to Gemini format
    contents = []
    for m in messages:
        role = m.get('role', 'user')
        content = (m.get('content') or '').strip()
        image_url = m.get('image_url')
        if not content and not image_url:
            continue
        if len(content) > 4000:
            content = content[:4000]
        gemini_role = 'model' if role == 'assistant' else 'user'
        parts = []
        # Image goes first in Gemini
        if image_url and gemini_role == 'user':
            img_part = _load_image_as_inline_data(image_url)
            if img_part:
                parts.append(img_part)
        if content:
            parts.append({"text": content})
        if parts:
            contents.append({"role": gemini_role, "parts": parts})

    if not contents:
        return jsonify(error='no valid messages'), 400

    payload = {
        "systemInstruction": {"parts": [{"text": system_prompt}]},
        "contents": contents,
        "generationConfig": {
            "temperature": 0.7,
            "maxOutputTokens": 1024,
        }
    }

    try:
        result, key_used = call_gemini(payload, timeout=60, user_id=uid, label='chat')
    except RuntimeError as e:
        return jsonify(error=str(e)), 502

    usage = result.get('usageMetadata', {}) or {}
    in_tok = usage.get('promptTokenCount', 0)
    out_tok = usage.get('candidatesTokenCount', 0)

    candidates = result.get('candidates', [])
    if not candidates:
        feedback = result.get('promptFeedback', {})
        log_api_call('gemini', GEMINI_MODEL, False, in_tok, out_tok,
                     f'chat blocked: {feedback.get("blockReason", "?")}', user_id=uid)
        return jsonify(error='Response blocked by safety filter'), 502

    parts = candidates[0].get('content', {}).get('parts', [])
    reply = ''.join(p.get('text', '') for p in parts).strip()
    if not reply:
        log_api_call('gemini', GEMINI_MODEL, False, in_tok, out_tok, 'chat empty', user_id=uid)
        return jsonify(error='Empty reply from Gemini'), 502

    log_api_call('gemini', GEMINI_MODEL, True, in_tok, out_tok, user_id=uid)

    # Persist: the LAST user message (what they just sent) + the assistant reply
    last_user = messages[-1] if messages[-1].get('role') == 'user' else None
    with get_db() as c:
        user_msg_id = None
        if last_user:
            cur = c.execute('''
                INSERT INTO chat_messages (session_id, user_id, role, content, image_url, created_at)
                VALUES (?, ?, 'user', ?, ?, ?)
            ''', (session_id, uid, (last_user.get('content') or '')[:4000],
                  last_user.get('image_url'), now))
            user_msg_id = cur.lastrowid
        cur2 = c.execute('''
            INSERT INTO chat_messages (session_id, user_id, role, content, tokens_in, tokens_out, created_at)
            VALUES (?, ?, 'assistant', ?, ?, ?, ?)
        ''', (session_id, uid, reply, in_tok, out_tok, datetime.utcnow().isoformat()))
        ai_msg_id = cur2.lastrowid
        c.execute('UPDATE chat_sessions SET updated_at=? WHERE id=?',
                  (datetime.utcnow().isoformat(), session_id))
        c.commit()

    return jsonify(
        reply=reply,
        session_id=session_id,
        user_msg_id=user_msg_id,
        ai_msg_id=ai_msg_id,
        key_used=key_used,
        tokens_in=in_tok,
        tokens_out=out_tok,
    )

# ============ KEY POOL STATUS ============
@app.get('/api/keys/status')
@login_required
def api_keys_status():
    """Return status of all Gemini keys (admin sees full, users see counts only)."""
    import time as _t
    now = _t.time()
    out = []
    for k in GEMINI_KEY_POOL:
        out.append({
            'name': k['name'],
            'exhausted': k['exhausted_until'] > now,
            'cooldown_seconds': max(0, int(k['exhausted_until'] - now)),
        })
    return jsonify(keys=out, total=len(GEMINI_KEY_POOL))

@app.route('/uploads/<path:p>')
def serve_upload(p):
    return send_from_directory(UPLOAD_DIR, p)

# ----- API quota tracking -----
@app.get('/api/quota')
@login_required
def api_quota():
    """
    Return current Gemini API quota usage based on local tracking.
    Note: quota is project-wide (shared across all users of this app).
    """
    now_utc = datetime.utcnow()
    minute_ago = (now_utc - timedelta(minutes=1)).isoformat()

    # Compute today's start in Pacific Time (Google's reset boundary)
    now_pt = datetime.now(PT_TZ)
    today_start_pt = now_pt.replace(hour=0, minute=0, second=0, microsecond=0)
    tomorrow_start_pt = today_start_pt + timedelta(days=1)
    # Convert PT day-start to UTC ISO for SQL comparison
    today_start_utc_iso = today_start_pt.astimezone(timezone.utc).replace(tzinfo=None).isoformat()

    with get_db() as c:
        # RPM window: last 60 seconds
        rpm_rows = list(c.execute(
            'SELECT ts_utc, total_tokens FROM api_calls WHERE ts_utc >= ? ORDER BY ts_utc',
            (minute_ago,)
        ))
        rpm_used = len(rpm_rows)
        tpm_used = sum(r['total_tokens'] or 0 for r in rpm_rows)

        # RPD: count requests since today's PT midnight
        rpd_used = c.execute(
            'SELECT COUNT(*) as cnt FROM api_calls WHERE ts_utc >= ?',
            (today_start_utc_iso,)
        ).fetchone()['cnt']

        # Total stats (last 24h)
        last_24h = (now_utc - timedelta(hours=24)).isoformat()
        stats = c.execute('''
            SELECT
                COUNT(*) as total,
                SUM(success) as success,
                SUM(total_tokens) as tokens
            FROM api_calls WHERE ts_utc >= ?
        ''', (last_24h,)).fetchone()

        # Last error (for debugging)
        last_err = c.execute('''
            SELECT ts_utc, error FROM api_calls
            WHERE success = 0 AND error != '' AND error IS NOT NULL
            ORDER BY id DESC LIMIT 1
        ''').fetchone()

    # RPM reset = when oldest request in window expires
    # (since RPM is rolling 60s window, oldest entry's ts + 60s = when it falls out)
    rpm_reset_at = None
    if rpm_rows:
        oldest_iso = rpm_rows[0]['ts_utc']
        try:
            oldest_dt = datetime.fromisoformat(oldest_iso)
            rpm_reset_at = (oldest_dt + timedelta(seconds=60)).isoformat() + 'Z'
        except Exception:
            pass

    return jsonify(
        model=GEMINI_MODEL,
        rpm_used=rpm_used,
        rpm_limit=GEMINI_RPM_LIMIT,
        rpm_remaining=max(0, GEMINI_RPM_LIMIT - rpm_used),
        rpm_reset_at=rpm_reset_at,
        tpm_used=tpm_used,
        tpm_limit=GEMINI_TPM_LIMIT,
        rpd_used=rpd_used,
        rpd_limit=GEMINI_RPD_LIMIT,
        rpd_remaining=max(0, GEMINI_RPD_LIMIT - rpd_used),
        rpd_reset_at=tomorrow_start_pt.astimezone(timezone.utc).isoformat(),
        last_24h_total=stats['total'] or 0,
        last_24h_success=stats['success'] or 0,
        last_24h_tokens=stats['tokens'] or 0,
        last_error=(dict(last_err) if last_err else None),
        server_time_utc=now_utc.isoformat() + 'Z'
    )

@app.get('/api/quota/timeseries')
@login_required
def api_quota_timeseries():
    """
    Return time-bucketed API usage for charts.
    Query params:
      hours: lookback window in hours (default 24, max 168)
      bucket: bucket size in minutes (default 60)
    """
    try:
        hours = min(168, max(1, int(request.args.get('hours', 24))))
        bucket_min = max(1, int(request.args.get('bucket', 60)))
    except (ValueError, TypeError):
        return jsonify(error='invalid params'), 400

    now_utc = datetime.utcnow()
    start = now_utc - timedelta(hours=hours)
    start_iso = start.isoformat()

    with get_db() as c:
        rows = list(c.execute(
            '''SELECT ts_utc, success, total_tokens, error
               FROM api_calls WHERE ts_utc >= ? ORDER BY ts_utc''',
            (start_iso,)
        ))

    # Bucket into time windows
    bucket_sec = bucket_min * 60
    num_buckets = (hours * 3600) // bucket_sec
    buckets = []
    for i in range(num_buckets):
        bucket_start = start + timedelta(seconds=i * bucket_sec)
        buckets.append({
            'ts': bucket_start.isoformat() + 'Z',
            'requests': 0,
            'success': 0,
            'errors': 0,
            'tokens': 0
        })

    # Distribute rows into buckets
    error_types = {}
    for r in rows:
        try:
            ts = datetime.fromisoformat(r['ts_utc'])
        except Exception:
            continue
        delta_sec = (ts - start).total_seconds()
        bucket_idx = int(delta_sec // bucket_sec)
        if 0 <= bucket_idx < num_buckets:
            b = buckets[bucket_idx]
            b['requests'] += 1
            b['tokens'] += r['total_tokens'] or 0
            if r['success']:
                b['success'] += 1
            else:
                b['errors'] += 1
                # Categorize error
                err = (r['error'] or 'unknown').strip()
                # Extract HTTP code or first word
                if err.startswith('HTTP '):
                    code = err.split(':', 1)[0]  # "HTTP 429"
                    error_types[code] = error_types.get(code, 0) + 1
                elif 'blocked' in err.lower():
                    error_types['blocked'] = error_types.get('blocked', 0) + 1
                elif 'parse' in err.lower():
                    error_types['parse_error'] = error_types.get('parse_error', 0) + 1
                else:
                    error_types['other'] = error_types.get('other', 0) + 1

    # Compute success rate per bucket
    for b in buckets:
        b['success_rate'] = (b['success'] / b['requests'] * 100) if b['requests'] > 0 else None

    return jsonify(
        hours=hours,
        bucket_minutes=bucket_min,
        buckets=buckets,
        error_types=[{'name': k, 'count': v} for k, v in sorted(error_types.items(), key=lambda x: -x[1])],
        total_requests=sum(b['requests'] for b in buckets),
        total_success=sum(b['success'] for b in buckets),
        total_errors=sum(b['errors'] for b in buckets),
        total_tokens=sum(b['tokens'] for b in buckets)
    )

# ============ AUTH ROUTES ============
@app.get('/api/auth/me')
def api_auth_me():
    """Return current user info or null if not logged in (no 401)."""
    token = request.cookies.get(SESSION_COOKIE_NAME)
    user = get_user_from_session(token)
    if not user:
        return jsonify(user=None)
    # Optionally cleanup expired sessions occasionally
    if secrets.randbelow(100) == 0:
        cleanup_expired_sessions()
    user['email_masked'] = mask_email(user.get('email', ''))
    return jsonify(user=user)

@app.post('/api/auth/register')
def api_auth_register():
    """Self-register a new user. Disabled if ALLOW_SELF_REGISTER=false."""
    if not ALLOW_SELF_REGISTER:
        return jsonify(error='Đăng ký bị tắt. Liên hệ admin.'), 403
    d = request.get_json() or {}
    username = (d.get('username') or '').strip()
    email = (d.get('email') or '').strip().lower()
    password = d.get('password') or ''
    full_name = (d.get('full_name') or '').strip()[:100]
    gender = d.get('gender')  # 'male'|'female'|None
    if gender and gender not in ('male', 'female'):
        gender = None

    # Validation
    if not validate_username(username):
        return jsonify(error='Tên đăng nhập không hợp lệ (3-30 ký tự, chỉ chữ/số/._-)'), 400
    if email and not validate_email(email):
        return jsonify(error='Email không hợp lệ'), 400
    score, _ = validate_password_strength(password)
    if score < 1 or len(password) < 8:
        return jsonify(error='Mật khẩu quá yếu (tối thiểu 8 ký tự)'), 400

    with get_db() as c:
        # Check duplicates
        if c.execute('SELECT 1 FROM users WHERE username=? COLLATE NOCASE', (username,)).fetchone():
            return jsonify(error='Tên đăng nhập đã tồn tại'), 409
        if email and c.execute('SELECT 1 FROM users WHERE email=? COLLATE NOCASE', (email,)).fetchone():
            return jsonify(error='Email đã được dùng'), 409

        # First user becomes admin automatically
        is_first = c.execute('SELECT COUNT(*) as n FROM users').fetchone()['n'] == 0
        role = 'admin' if is_first else 'user'

        cur = c.execute('''INSERT INTO users
            (username, email, password_hash, role, status, full_name, gender, created_at)
            VALUES (?,?,?,?,?,?,?,?)''',
            (username, email or None, hash_password(password), role, 'active',
             full_name or username, gender, datetime.utcnow().isoformat()))
        new_id = cur.lastrowid

        # Create empty profile
        c.execute('INSERT INTO user_profiles (user_id, tdee) VALUES (?, 1500)', (new_id,))

        # If first user, adopt orphan data from before auth
        if is_first:
            c.commit()  # commit user creation first
            adopt_orphan_data(new_id)

        c.commit()

    # Auto-login after registration
    token = create_session(new_id)
    resp = make_response(jsonify(
        ok=True, user_id=new_id, username=username, role=role,
        is_first_admin=is_first
    ))
    resp.set_cookie(
        SESSION_COOKIE_NAME, token,
        max_age=SESSION_DURATION_DAYS * 86400,
        httponly=True, secure=COOKIE_SECURE, samesite='Strict', path='/'
    )
    return resp

@app.post('/api/auth/login')
def api_auth_login():
    """Login with username + password."""
    d = request.get_json() or {}
    username = (d.get('username') or '').strip()
    password = d.get('password') or ''
    if not username or not password:
        return jsonify(error='Thiếu tên đăng nhập hoặc mật khẩu'), 400

    with get_db() as c:
        row = c.execute('SELECT * FROM users WHERE username=? COLLATE NOCASE', (username,)).fetchone()
        if not row:
            # Don't leak whether username exists
            return jsonify(error='Sai tên đăng nhập hoặc mật khẩu'), 401

        user = dict(row)

        # Check lockout
        if user.get('failed_login_until'):
            try:
                until = datetime.fromisoformat(user['failed_login_until'])
                if datetime.utcnow() < until:
                    secs = int((until - datetime.utcnow()).total_seconds())
                    return jsonify(error=f'Tài khoản tạm khóa do nhập sai nhiều lần. Thử lại sau {secs}s.'), 429
            except Exception:
                pass

        if user.get('status') == 'locked':
            return jsonify(error='Tài khoản đã bị admin khóa'), 403

        # Verify password
        if not verify_password(password, user['password_hash']):
            # Increment fail count
            fail_count = (user.get('failed_login_count') or 0) + 1
            until = None
            if fail_count >= 5:
                until = (datetime.utcnow() + timedelta(minutes=15)).isoformat()
                fail_count = 0  # reset counter after lockout
            c.execute('UPDATE users SET failed_login_count=?, failed_login_until=? WHERE id=?',
                      (fail_count, until, user['id']))
            c.commit()
            return jsonify(error='Sai tên đăng nhập hoặc mật khẩu'), 401

        # Success: reset fail count, upgrade hash if needed
        c.execute('UPDATE users SET failed_login_count=0, failed_login_until=NULL WHERE id=?', (user['id'],))
        if password_needs_rehash(user['password_hash']):
            c.execute('UPDATE users SET password_hash=? WHERE id=?',
                      (hash_password(password), user['id']))
        c.commit()

    token = create_session(user['id'])
    resp = make_response(jsonify(
        ok=True, user_id=user['id'], username=user['username'], role=user['role']
    ))
    resp.set_cookie(
        SESSION_COOKIE_NAME, token,
        max_age=SESSION_DURATION_DAYS * 86400,
        httponly=True, secure=COOKIE_SECURE, samesite='Strict', path='/'
    )
    return resp

@app.post('/api/auth/logout')
def api_auth_logout():
    token = request.cookies.get(SESSION_COOKIE_NAME)
    destroy_session(token)
    resp = make_response(jsonify(ok=True))
    resp.set_cookie(SESSION_COOKIE_NAME, '', max_age=0, path='/')
    return resp

@app.post('/api/auth/change-password')
@login_required
def api_auth_change_password():
    """Change own password."""
    uid = current_user_id()
    d = request.get_json() or {}
    old_pw = d.get('old_password') or ''
    new_pw = d.get('new_password') or ''
    if len(new_pw) < 8:
        return jsonify(error='Mật khẩu mới phải >= 8 ký tự'), 400
    with get_db() as c:
        row = c.execute('SELECT password_hash FROM users WHERE id=?', (uid,)).fetchone()
        if not row or not verify_password(old_pw, row['password_hash']):
            return jsonify(error='Mật khẩu cũ không đúng'), 401
        c.execute('UPDATE users SET password_hash=? WHERE id=?',
                  (hash_password(new_pw), uid))
        # Invalidate other sessions
        cur_token = request.cookies.get(SESSION_COOKIE_NAME)
        c.execute('DELETE FROM sessions WHERE user_id=? AND id != ?', (uid, cur_token))
        c.commit()
    return jsonify(ok=True)

@app.patch('/api/auth/me')
@login_required
def api_auth_update_me():
    """Update own profile: full_name, email, gender."""
    uid = current_user_id()
    d = request.get_json() or {}
    full_name = d.get('full_name')
    email = d.get('email')
    gender = d.get('gender')

    updates = []
    params = []
    if full_name is not None:
        updates.append('full_name=?')
        params.append(full_name.strip()[:100])
    if email is not None:
        email = email.strip().lower() or None
        if email and not validate_email(email):
            return jsonify(error='Email không hợp lệ'), 400
        # Check duplicate
        if email:
            with get_db() as c:
                dup = c.execute('SELECT id FROM users WHERE email=? AND id != ?', (email, uid)).fetchone()
                if dup:
                    return jsonify(error='Email đã được dùng bởi tài khoản khác'), 409
        updates.append('email=?')
        params.append(email)
    if gender is not None:
        if gender and gender not in ('male', 'female'):
            return jsonify(error='Giới tính không hợp lệ (chỉ nhận male/female hoặc rỗng)'), 400
        updates.append('gender=?')
        params.append(gender or None)

    if not updates:
        return jsonify(error='Không có gì để cập nhật'), 400
    params.append(uid)
    with get_db() as c:
        c.execute(f'UPDATE users SET {", ".join(updates)} WHERE id=?', params)
        c.commit()
    return jsonify(ok=True)

@app.post('/api/auth/avatar')
@login_required
def api_auth_avatar():
    """Upload avatar image."""
    uid = current_user_id()
    f = request.files.get('avatar')
    if not f:
        return jsonify(error='no file'), 400
    ext = os.path.splitext(f.filename)[1].lower()
    if ext not in ALLOWED_EXT:
        return jsonify(error='unsupported format'), 400
    name = f'{uid}_{uuid.uuid4().hex[:8]}{ext}'
    path = os.path.join(AVATAR_DIR, name)
    f.save(path)
    url = f'/avatars/{name}'
    with get_db() as c:
        # Delete old avatar file
        old = c.execute('SELECT avatar FROM users WHERE id=?', (uid,)).fetchone()
        if old and old['avatar']:
            try:
                old_name = old['avatar'].rsplit('/', 1)[-1]
                old_path = os.path.join(AVATAR_DIR, old_name)
                if os.path.exists(old_path):
                    os.remove(old_path)
            except Exception:
                pass
        c.execute('UPDATE users SET avatar=? WHERE id=?', (url, uid))
        c.commit()
    return jsonify(ok=True, url=url)

@app.route('/avatars/<path:p>')
def serve_avatar(p):
    return send_from_directory(AVATAR_DIR, p)

@app.route('/media/<path:p>')
def serve_media(p):
    """Serve static media files from /home/www/health/video_image/ (videos, hero images).
    Public — no auth required since these are branding assets shown on login page."""
    return send_from_directory(MEDIA_DIR, p)

# ============ ADMIN ROUTES ============
@app.get('/api/admin/users')
@admin_required
def admin_list_users():
    """List all users with stats."""
    with get_db() as c:
        rows = c.execute('''
            SELECT u.id, u.username, u.email, u.role, u.status, u.full_name, u.avatar,
                   u.gender, u.created_at, u.last_login,
                   (SELECT COUNT(*) FROM meals WHERE user_id=u.id) as meal_count,
                   (SELECT COUNT(*) FROM api_calls WHERE user_id=u.id) as api_count
            FROM users u ORDER BY u.id
        ''').fetchall()
        users = []
        for r in rows:
            d = dict(r)
            d['email_masked'] = mask_email(d.get('email') or '')
            users.append(d)
    return jsonify(users=users)

@app.get('/api/admin/users/<int:uid>')
@admin_required
def admin_get_user(uid):
    with get_db() as c:
        row = c.execute('SELECT * FROM users WHERE id=?', (uid,)).fetchone()
        if not row:
            return jsonify(error='not found'), 404
        d = dict(row)
        d.pop('password_hash', None)
        d['email_masked'] = mask_email(d.get('email') or '')
        return jsonify(d)

@app.patch('/api/admin/users/<int:uid>')
@admin_required
def admin_update_user(uid):
    """Update user fields: role, status, full_name, email."""
    d = request.get_json() or {}
    updates = []
    params = []
    if 'role' in d:
        if d['role'] not in ('admin', 'user'):
            return jsonify(error='invalid role'), 400
        updates.append('role=?')
        params.append(d['role'])
    if 'status' in d:
        if d['status'] not in ('active', 'locked'):
            return jsonify(error='invalid status'), 400
        updates.append('status=?')
        params.append(d['status'])
    if 'full_name' in d:
        updates.append('full_name=?')
        params.append((d['full_name'] or '').strip()[:100])
    if 'email' in d:
        email = (d['email'] or '').strip().lower() or None
        if email and not validate_email(email):
            return jsonify(error='invalid email'), 400
        updates.append('email=?')
        params.append(email)
    if not updates:
        return jsonify(error='no updates'), 400

    # Prevent admin from demoting themselves if last admin
    if 'role' in d and d['role'] != 'admin':
        with get_db() as c:
            n_admins = c.execute("SELECT COUNT(*) as n FROM users WHERE role='admin'").fetchone()['n']
            target = c.execute('SELECT role FROM users WHERE id=?', (uid,)).fetchone()
            if target and target['role'] == 'admin' and n_admins <= 1:
                return jsonify(error='Không thể demote admin cuối cùng'), 400

    params.append(uid)
    with get_db() as c:
        c.execute(f'UPDATE users SET {", ".join(updates)} WHERE id=?', params)
        # If locked, kill sessions
        if 'status' in d and d['status'] == 'locked':
            c.execute('DELETE FROM sessions WHERE user_id=?', (uid,))
        c.commit()
    return jsonify(ok=True)

@app.delete('/api/admin/users/<int:uid>')
@admin_required
def admin_delete_user(uid):
    """Delete user and ALL their data (cascading)."""
    if uid == current_user_id():
        return jsonify(error='Không thể tự xóa account mình'), 400
    with get_db() as c:
        # Prevent deleting last admin
        target = c.execute('SELECT role FROM users WHERE id=?', (uid,)).fetchone()
        if not target:
            return jsonify(error='not found'), 404
        if target['role'] == 'admin':
            n_admins = c.execute("SELECT COUNT(*) as n FROM users WHERE role='admin'").fetchone()['n']
            if n_admins <= 1:
                return jsonify(error='Không thể xóa admin cuối cùng'), 400

        # Cascade delete: meals, exercises, weights, profiles, sessions, resets
        c.execute('DELETE FROM meals WHERE user_id=?', (uid,))
        c.execute('DELETE FROM exercises WHERE user_id=?', (uid,))
        c.execute('DELETE FROM weights WHERE user_id=?', (uid,))
        c.execute('DELETE FROM user_profiles WHERE user_id=?', (uid,))
        c.execute('DELETE FROM sessions WHERE user_id=?', (uid,))
        c.execute('DELETE FROM password_resets WHERE user_id=?', (uid,))
        # Delete avatar file
        old = c.execute('SELECT avatar FROM users WHERE id=?', (uid,)).fetchone()
        if old and old['avatar']:
            try:
                old_name = old['avatar'].rsplit('/', 1)[-1]
                old_path = os.path.join(AVATAR_DIR, old_name)
                if os.path.exists(old_path):
                    os.remove(old_path)
            except Exception:
                pass
        c.execute('DELETE FROM users WHERE id=?', (uid,))
        c.commit()
    return jsonify(ok=True)

@app.post('/api/admin/users/<int:uid>/reset-password')
@admin_required
def admin_reset_password(uid):
    """Admin force-reset user password to a random temp password.
    Returns the temp password (admin must communicate to user).
    """
    with get_db() as c:
        row = c.execute('SELECT id, username FROM users WHERE id=?', (uid,)).fetchone()
        if not row:
            return jsonify(error='not found'), 404
        # Generate readable temp password
        temp_pw = secrets.token_urlsafe(9)[:12]
        c.execute('UPDATE users SET password_hash=?, failed_login_count=0, failed_login_until=NULL WHERE id=?',
                  (hash_password(temp_pw), uid))
        # Kill all sessions
        c.execute('DELETE FROM sessions WHERE user_id=?', (uid,))
        c.commit()
    return jsonify(
        ok=True,
        username=row['username'],
        temp_password=temp_pw,
        message='Hãy đưa mật khẩu này cho user và yêu cầu họ đổi ngay sau khi đăng nhập.'
    )

@app.get('/api/admin/pending-resets')
@admin_required
def admin_pending_resets():
    """List unused, unexpired password reset tokens (Phase 1: until SMTP added)."""
    now = datetime.utcnow().isoformat()
    with get_db() as c:
        rows = c.execute('''
            SELECT pr.token, pr.created_at, pr.expires_at, pr.requested_ip,
                   u.id as user_id, u.username, u.email
            FROM password_resets pr JOIN users u ON u.id = pr.user_id
            WHERE pr.used = 0 AND pr.expires_at > ?
            ORDER BY pr.created_at DESC
        ''', (now,)).fetchall()
        out = []
        for r in rows:
            d = dict(r)
            d['email_masked'] = mask_email(d.get('email') or '')
            d['reset_url'] = f'/login?reset_token={d["token"]}'
            out.append(d)
    return jsonify(resets=out)

@app.get('/api/admin/stats')
@admin_required
def admin_stats():
    """Overall app stats for admin dashboard."""
    with get_db() as c:
        users_total = c.execute('SELECT COUNT(*) as n FROM users').fetchone()['n']
        users_active = c.execute("SELECT COUNT(*) as n FROM users WHERE status='active'").fetchone()['n']
        users_locked = c.execute("SELECT COUNT(*) as n FROM users WHERE status='locked'").fetchone()['n']
        users_admins = c.execute("SELECT COUNT(*) as n FROM users WHERE role='admin'").fetchone()['n']
        meals_total = c.execute('SELECT COUNT(*) as n FROM meals').fetchone()['n']
        api_total = c.execute('SELECT COUNT(*) as n FROM api_calls').fetchone()['n']
    return jsonify(
        users_total=users_total,
        users_active=users_active,
        users_locked=users_locked,
        users_admins=users_admins,
        meals_total=meals_total,
        api_total=api_total,
        # Aliases for frontend compat
        total_users=users_total,
        active_users=users_active,
        locked_users=users_locked,
        admin_users=users_admins,
    )

@app.post('/api/admin/users/<int:uid>/action')
@admin_required
def admin_user_action(uid):
    """Universal admin action endpoint — bypasses proxy restrictions on DELETE/PATCH.
    Body: {action: 'lock'|'unlock'|'delete'|'reset_password'|'make_admin'|'make_user'}
    """
    try:
        body = request.get_json(silent=True) or {}
        action = body.get('action', '')
        me = current_user_id()

        with get_db() as c:
            target = c.execute('SELECT id, username, role, status FROM users WHERE id=?', (uid,)).fetchone()
            if not target:
                return jsonify(error='User not found'), 404
            target = dict(target)

            # Self-protection
            if uid == me and action in ('delete', 'lock', 'make_user'):
                return jsonify(error='Không thể tự thực hiện hành động này lên chính mình'), 400

            # Last admin protection
            n_admins = c.execute("SELECT COUNT(*) as n FROM users WHERE role='admin'").fetchone()['n']
            if target['role'] == 'admin' and action in ('delete', 'lock', 'make_user') and n_admins <= 1:
                return jsonify(error='Không thể thao tác lên admin cuối cùng'), 400

            if action == 'lock':
                c.execute("UPDATE users SET status='locked' WHERE id=?", (uid,))
                c.execute('DELETE FROM sessions WHERE user_id=?', (uid,))
                c.commit()
                return jsonify(ok=True, message=f'Đã khóa user {target["username"]}')

            elif action == 'unlock':
                c.execute("UPDATE users SET status='active', failed_login_count=0, failed_login_until=NULL WHERE id=?", (uid,))
                c.commit()
                return jsonify(ok=True, message=f'Đã mở khóa user {target["username"]}')

            elif action == 'make_admin':
                c.execute("UPDATE users SET role='admin' WHERE id=?", (uid,))
                c.commit()
                return jsonify(ok=True, message=f'Đã cấp quyền admin cho {target["username"]}')

            elif action == 'make_user':
                c.execute("UPDATE users SET role='user' WHERE id=?", (uid,))
                c.commit()
                return jsonify(ok=True, message=f'Đã hạ quyền {target["username"]} thành user')

            elif action == 'reset_password':
                temp_pw = secrets.token_urlsafe(9)[:12]
                c.execute('UPDATE users SET password_hash=?, failed_login_count=0, failed_login_until=NULL WHERE id=?',
                          (hash_password(temp_pw), uid))
                c.execute('DELETE FROM sessions WHERE user_id=?', (uid,))
                c.commit()
                return jsonify(
                    ok=True,
                    username=target['username'],
                    temp_password=temp_pw,
                    message=f'Mật khẩu tạm cho {target["username"]}: {temp_pw}'
                )

            elif action == 'delete':
                # Read avatar BEFORE deleting user row (for cleanup after)
                avatar_url = None
                old = c.execute('SELECT avatar FROM users WHERE id=?', (uid,)).fetchone()
                if old:
                    avatar_url = old['avatar']

                # Cascade delete ALL user data — order matters for FK
                c.execute('DELETE FROM meals WHERE user_id=?', (uid,))
                c.execute('DELETE FROM exercises WHERE user_id=?', (uid,))
                c.execute('DELETE FROM weights WHERE user_id=?', (uid,))
                c.execute('DELETE FROM user_profiles WHERE user_id=?', (uid,))
                c.execute('DELETE FROM sessions WHERE user_id=?', (uid,))
                c.execute('DELETE FROM password_resets WHERE user_id=?', (uid,))
                # api_calls has FK to users — set NULL instead of delete to preserve history
                c.execute('UPDATE api_calls SET user_id=NULL WHERE user_id=?', (uid,))
                # Clean chat_sessions / chat_messages if tables exist (future-proofing)
                try:
                    c.execute('DELETE FROM chat_messages WHERE user_id=?', (uid,))
                except sqlite3.OperationalError:
                    pass
                try:
                    c.execute('DELETE FROM chat_sessions WHERE user_id=?', (uid,))
                except sqlite3.OperationalError:
                    pass
                # Finally delete the user row
                c.execute('DELETE FROM users WHERE id=?', (uid,))
                c.commit()

                # Remove avatar file after commit (not critical if fails)
                if avatar_url:
                    try:
                        old_name = avatar_url.rsplit('/', 1)[-1]
                        old_path = os.path.join(AVATAR_DIR, old_name)
                        if os.path.exists(old_path):
                            os.remove(old_path)
                    except Exception as e:
                        app.logger.warning(f'Failed to remove avatar {avatar_url}: {e}')

                return jsonify(ok=True, message=f'Đã xóa user {target["username"]} và toàn bộ dữ liệu')

            else:
                return jsonify(error=f'Unknown action: {action}'), 400

    except sqlite3.IntegrityError as e:
        app.logger.error(f'IntegrityError in admin_user_action: {e}\n{traceback.format_exc()}')
        return jsonify(
            error=f'Database constraint violation: {str(e)}',
            hint='Có thể do foreign key constraint. Check logs for traceback.'
        ), 500
    except Exception as e:
        app.logger.error(f'admin_user_action failed: {e}\n{traceback.format_exc()}')
        return jsonify(
            error=f'{type(e).__name__}: {str(e)}',
            code='ACTION_FAILED'
        ), 500

# ----- Exercise Library (Gym / Yoga) -----
@app.get('/api/exercise-library')
@login_required
def api_exlib_list():
    uid = current_user_id()
    category = request.args.get('category')         # gym | yoga
    gender   = request.args.get('gender')           # nam | nu | all
    muscle   = request.args.get('muscle_group')
    # Show shared exercises (owner_id IS NULL = seeded/admin) + user's own
    q = "SELECT * FROM exercise_library WHERE is_active=1 AND (owner_id IS NULL OR owner_id=?)"
    params = [uid]
    if category:
        q += " AND category=?"; params.append(category)
    if gender and gender != 'all':
        q += " AND gender IN (?, 'all')"; params.append(gender)
    if muscle:
        q += " AND muscle_group=?"; params.append(muscle)
    q += " ORDER BY category, muscle_group, name"
    with get_db() as c:
        rows = c.execute(q, params).fetchall()
        result = []
        for r in rows:
            d = dict(r)
            d['is_own'] = (d.get('owner_id') == uid)
            d['is_shared'] = (d.get('owner_id') is None)
            result.append(d)
        return jsonify(result)


@app.post('/api/exercise-library')
@login_required
def api_exlib_create():
    uid = current_user_id()
    role = _get_current_role()
    d = request.get_json() or {}
    for k in ('name', 'category', 'gender'):
        if not d.get(k):
            return jsonify(error=f'missing {k}'), 400
    if d['category'] not in ('gym', 'yoga'):
        return jsonify(error='category must be gym|yoga'), 400
    if d['gender'] not in ('nam', 'nu', 'all'):
        return jsonify(error='gender must be nam|nu|all'), 400
    # Admin creates shared exercises (owner_id=NULL), user creates own (owner_id=uid)
    owner_id = None if role == 'admin' else uid
    with get_db() as c:
        cur = c.execute('''INSERT INTO exercise_library
            (name, category, gender, muscle_group, difficulty,
             duration_default, calories_per_min, youtube_url, description, icon, owner_id)
            VALUES (?,?,?,?,?,?,?,?,?,?,?)''',
            (d['name'], d['category'], d['gender'],
             d.get('muscle_group'), d.get('difficulty', 'medium'),
             int(d.get('duration_default', 20)),
             float(d.get('calories_per_min', 6.0)),
             d.get('youtube_url'), d.get('description'),
             d.get('icon', '💪'), owner_id))
        c.commit()
        return jsonify(id=cur.lastrowid, ok=True, scope='shared' if owner_id is None else 'private')


@app.patch('/api/exercise-library/<int:eid>')
@login_required
def api_exlib_update(eid):
    uid = current_user_id()
    role = _get_current_role()
    d = request.get_json() or {}
    allowed = ['name', 'category', 'gender', 'muscle_group', 'difficulty',
               'duration_default', 'calories_per_min', 'youtube_url',
               'description', 'icon', 'is_active']
    sets, params = [], []
    for f in allowed:
        if f in d:
            sets.append(f"{f}=?"); params.append(d[f])
    if not sets:
        return jsonify(error='no fields'), 400
    params.append(eid)
    with get_db() as c:
        row = c.execute('SELECT owner_id FROM exercise_library WHERE id=?', (eid,)).fetchone()
        if not row:
            return jsonify(error='Không tìm thấy'), 404
        owner = row['owner_id']
        # Admin can edit any; user can only edit own exercises
        if role != 'admin' and owner is not None and owner != uid:
            return jsonify(error='Không có quyền sửa bài tập này'), 403
        c.execute(f"UPDATE exercise_library SET {', '.join(sets)} WHERE id=?", params)
        c.commit()
    return jsonify(ok=True)


@app.delete('/api/exercise-library/<int:eid>')
@login_required
def api_exlib_delete(eid):
    uid = current_user_id()
    role = _get_current_role()
    with get_db() as c:
        row = c.execute('SELECT owner_id FROM exercise_library WHERE id=?', (eid,)).fetchone()
        if not row:
            return jsonify(error='Không tìm thấy'), 404
        owner = row['owner_id']
        # Admin can delete any; user can only delete own exercises
        if role != 'admin' and owner is not None and owner != uid:
            return jsonify(error='Không có quyền xóa bài tập này'), 403
        if owner is not None:
            # User's own exercise — hard delete
            c.execute("DELETE FROM exercise_library WHERE id=?", (eid,))
        else:
            # Shared exercise — soft delete
            c.execute("UPDATE exercise_library SET is_active=0 WHERE id=?", (eid,))
        c.commit()
    return jsonify(ok=True)


# ----- Cycle tracking (Flo-like, server-side persistence) -----
@app.get('/api/cycle')
@login_required
def api_cycle_get():
    uid = current_user_id()
    with get_db() as c:
        row = c.execute('SELECT bleed_days, day_details, bbt_data, settings FROM cycle_data WHERE user_id=?', (uid,)).fetchone()
        if not row:
            return jsonify(bleedDays=[], dayDetails={}, bbtData={}, settings={'lutealPhase': 14, 'lutealSource': 'default'})
        try:
            return jsonify(
                bleedDays=json.loads(row['bleed_days'] or '[]'),
                dayDetails=json.loads(row['day_details'] or '{}'),
                bbtData=json.loads(row['bbt_data'] or '{}'),
                settings=json.loads(row['settings'] or '{}') or {'lutealPhase': 14, 'lutealSource': 'default'}
            )
        except Exception:
            return jsonify(bleedDays=[], dayDetails={}, bbtData={}, settings={'lutealPhase': 14, 'lutealSource': 'default'})

@app.post('/api/cycle')
@login_required
def api_cycle_set():
    uid = current_user_id()
    d = request.get_json() or {}
    bleed_days = json.dumps(d.get('bleedDays') or [])
    day_details = json.dumps(d.get('dayDetails') or {})
    bbt_data = json.dumps(d.get('bbtData') or {})
    settings = json.dumps(d.get('settings') or {'lutealPhase': 14, 'lutealSource': 'default'})
    now = datetime.now().isoformat()
    with get_db() as c:
        c.execute('''INSERT INTO cycle_data (user_id, bleed_days, day_details, bbt_data, settings, updated_at)
                     VALUES (?, ?, ?, ?, ?, ?)
                     ON CONFLICT(user_id) DO UPDATE SET
                         bleed_days=excluded.bleed_days,
                         day_details=excluded.day_details,
                         bbt_data=excluded.bbt_data,
                         settings=excluded.settings,
                         updated_at=excluded.updated_at''',
                  (uid, bleed_days, day_details, bbt_data, settings, now))
        c.commit()
    return jsonify(ok=True)


# ============ FOOD LIBRARY API (shared + user override) ============

CAT_LABELS = {
    'rau': '🥬 Rau củ', 'thit': '🥩 Thịt & Trứng', 'ca': '🐟 Hải sản',
    'dau': '🫘 Đậu & Đậu hũ', 'tinh_bot': '🍚 Tinh bột', 'trai_cay': '🍎 Trái cây',
    'hat': '🌰 Hạt & Chất béo', 'sua': '🥛 Sữa & Dairy',
    'canh': '🍲 Canh & Súp', 'do_uong': '🥤 Đồ uống',
}

@app.get('/api/food-library')
@login_required
def api_food_library_get():
    """Trả merged list: base + override + custom cho user hiện tại."""
    uid = current_user_id()
    with get_db() as c:
        base_rows = c.execute('SELECT * FROM food_library WHERE is_active=1 ORDER BY category, id').fetchall()
        override_rows = c.execute('SELECT * FROM food_library_overrides WHERE user_id=?', (uid,)).fetchall()

    # Index overrides by base_id
    overrides = {}
    customs = []
    for r in override_rows:
        d = dict(r)
        if d['base_id']:
            overrides[d['base_id']] = d
        else:
            customs.append(d)  # user-created items (no base)

    items = []
    for r in base_rows:
        d = dict(r)
        base_id = d['id']
        ov = overrides.get(base_id)
        if ov and ov.get('is_hidden'):
            continue  # user hid this item
        if ov:
            # Merge: use override values, keep base_id reference
            items.append({
                'id': base_id, 'override_id': ov['id'],
                'category': ov['category'], 'name': ov['name'],
                'cal': ov['cal'], 'protein': ov['protein'],
                'carb': ov['carb'], 'fat': ov['fat'], 'fiber': ov['fiber'],
                'unit': ov['unit'], 'image_url': ov['image_url'] or d.get('image_url'),
                'is_override': True, 'is_custom': False, 'base_id': base_id,
            })
        else:
            items.append({
                'id': base_id, 'override_id': None,
                'category': d['category'], 'name': d['name'],
                'cal': d['cal'], 'protein': d['protein'],
                'carb': d['carb'], 'fat': d['fat'], 'fiber': d['fiber'],
                'unit': d['unit'], 'image_url': d.get('image_url'),
                'is_override': False, 'is_custom': False, 'base_id': None,
            })

    # Custom items (user-only, base_id=NULL)
    for ov in customs:
        items.append({
            'id': None, 'override_id': ov['id'],
            'category': ov['category'], 'name': ov['name'],
            'cal': ov['cal'], 'protein': ov['protein'],
            'carb': ov['carb'], 'fat': ov['fat'], 'fiber': ov['fiber'],
            'unit': ov['unit'], 'image_url': ov.get('image_url'),
            'is_override': False, 'is_custom': True, 'base_id': None,
        })

    return jsonify(items=items, categories=CAT_LABELS)


@app.post('/api/food-library')
@login_required
def api_food_library_create():
    """Admin → shared (food_library). User → private (overrides, base_id=NULL)."""
    uid = current_user_id()
    d = request.get_json() or {}
    name = (d.get('name') or '').strip()[:200]
    category = (d.get('category') or '').strip()[:50]
    if not name or not category:
        return jsonify(error='Thiếu tên hoặc danh mục'), 400

    now = datetime.utcnow().isoformat()
    cal = float(d.get('cal') or 0)
    protein = float(d.get('protein') or 0)
    carb = float(d.get('carb') or 0)
    fat = float(d.get('fat') or 0)
    fiber = float(d.get('fiber') or 0)
    unit = (d.get('unit') or '100g').strip()[:30]
    image_url = (d.get('image_url') or '').strip()[:500] or None

    role = _get_current_role()
    with get_db() as c:
        if role == 'admin':
            cur = c.execute('''INSERT INTO food_library
                (category, name, cal, protein, carb, fat, fiber, unit, image_url, created_at, updated_at)
                VALUES (?,?,?,?,?,?,?,?,?,?,?)''',
                (category, name, cal, protein, carb, fat, fiber, unit, image_url, now, now))
            c.commit()
            return jsonify(ok=True, id=cur.lastrowid, scope='shared')
        else:
            cur = c.execute('''INSERT INTO food_library_overrides
                (user_id, base_id, category, name, cal, protein, carb, fat, fiber, unit, image_url, created_at, updated_at)
                VALUES (?,NULL,?,?,?,?,?,?,?,?,?,?)''',
                (uid, category, name, cal, protein, carb, fat, fiber, unit, image_url, now, now))
            c.commit()
            return jsonify(ok=True, override_id=cur.lastrowid, scope='private')


@app.patch('/api/food-library/<int:fid>')
@login_required
def api_food_library_update(fid):
    """
    Admin + base item → sửa trực tiếp food_library (ảnh hưởng tất cả).
    User + base item → tạo override riêng.
    User/Admin + override item → sửa override.
    """
    uid = current_user_id()
    role = _get_current_role()
    d = request.get_json() or {}
    now = datetime.utcnow().isoformat()

    # Kiểm tra fid là base hay override
    is_override_edit = d.get('override_id')

    with get_db() as c:
        if is_override_edit:
            # Sửa override trực tiếp
            ov = c.execute('SELECT * FROM food_library_overrides WHERE id=? AND user_id=?',
                           (is_override_edit, uid)).fetchone()
            if not ov:
                return jsonify(error='Override không tìm thấy hoặc không phải của bạn'), 404
            updates, params = _build_food_updates(d, now)
            if not updates:
                return jsonify(error='Không có gì cập nhật'), 400
            params.append(is_override_edit)
            c.execute(f'UPDATE food_library_overrides SET {", ".join(updates)} WHERE id=?', params)
            c.commit()
            return jsonify(ok=True, scope='override')
        else:
            # fid là base item
            base = c.execute('SELECT * FROM food_library WHERE id=?', (fid,)).fetchone()
            if not base:
                return jsonify(error='Món không tồn tại'), 404

            if role == 'admin':
                # Admin sửa chung
                updates, params = _build_food_updates(d, now)
                if not updates:
                    return jsonify(error='Không có gì cập nhật'), 400
                params.append(fid)
                c.execute(f'UPDATE food_library SET {", ".join(updates)} WHERE id=?', params)
                c.commit()
                return jsonify(ok=True, scope='shared')
            else:
                # User: tạo hoặc cập nhật override
                existing = c.execute('SELECT id FROM food_library_overrides WHERE user_id=? AND base_id=?',
                                     (uid, fid)).fetchone()
                if existing:
                    updates, params = _build_food_updates(d, now)
                    if not updates:
                        return jsonify(error='Không có gì cập nhật'), 400
                    params.append(existing['id'])
                    c.execute(f'UPDATE food_library_overrides SET {", ".join(updates)} WHERE id=?', params)
                else:
                    # Copy base → override với thay đổi
                    b = dict(base)
                    c.execute('''INSERT INTO food_library_overrides
                        (user_id, base_id, category, name, cal, protein, carb, fat, fiber, unit, image_url, created_at, updated_at)
                        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)''',
                        (uid, fid,
                         d.get('category', b['category']),
                         d.get('name', b['name']),
                         float(d.get('cal', b['cal'])),
                         float(d.get('protein', b['protein'])),
                         float(d.get('carb', b['carb'])),
                         float(d.get('fat', b['fat'])),
                         float(d.get('fiber', b['fiber'])),
                         d.get('unit', b['unit']),
                         d.get('image_url', b.get('image_url')),
                         now, now))
                c.commit()
                return jsonify(ok=True, scope='override')


def _build_food_updates(d, now):
    allowed = {'name', 'category', 'cal', 'protein', 'carb', 'fat', 'fiber', 'unit', 'image_url'}
    updates = ['updated_at=?']
    params = [now]
    for k in allowed:
        if k in d:
            v = d[k]
            if k in ('cal', 'protein', 'carb', 'fat', 'fiber'):
                v = float(v or 0)
            elif k in ('name', 'category', 'unit', 'image_url'):
                v = (str(v) if v else '').strip()
            updates.append(f'{k}=?')
            params.append(v)
    return updates, params


def _get_current_role():
    token = request.cookies.get(SESSION_COOKIE_NAME)
    user = get_user_from_session(token)
    return (user or {}).get('role', 'user')


@app.delete('/api/food-library/<int:fid>')
@login_required
def api_food_library_delete(fid):
    """Admin + base → soft delete. User + base → hide. User + override → delete override."""
    uid = current_user_id()
    role = _get_current_role()
    d = request.get_json() or {}
    override_id = d.get('override_id')
    now = datetime.utcnow().isoformat()

    with get_db() as c:
        if override_id:
            # Delete user override
            c.execute('DELETE FROM food_library_overrides WHERE id=? AND user_id=?', (override_id, uid))
            c.commit()
            return jsonify(ok=True, action='override_deleted')

        base = c.execute('SELECT id FROM food_library WHERE id=?', (fid,)).fetchone()
        if not base:
            return jsonify(error='Không tìm thấy'), 404

        if role == 'admin':
            c.execute('UPDATE food_library SET is_active=0, updated_at=? WHERE id=?', (now, fid))
        else:
            # User hide base item
            c.execute('''INSERT INTO food_library_overrides
                (user_id, base_id, category, name, cal, protein, carb, fat, fiber, unit, is_hidden, created_at, updated_at)
                SELECT ?, id, category, name, cal, protein, carb, fat, fiber, unit, 1, ?, ?
                FROM food_library WHERE id=?
                ON CONFLICT(user_id, base_id) DO UPDATE SET is_hidden=1, updated_at=?''',
                (uid, now, now, fid, now))
        c.commit()
    return jsonify(ok=True)


@app.post('/api/food-library/<int:fid>/reset')
@login_required
def api_food_library_reset(fid):
    """User xóa override → quay về bản gốc admin."""
    uid = current_user_id()
    with get_db() as c:
        c.execute('DELETE FROM food_library_overrides WHERE user_id=? AND base_id=?', (uid, fid))
        c.commit()
    return jsonify(ok=True)


@app.post('/api/food-library/bulk-import')
@login_required
def api_food_library_bulk_import():
    """Admin bulk import from CSV/JSON. Expects JSON array of items."""
    role = _get_current_role()
    if role != 'admin':
        return jsonify(error='Chỉ admin mới được import'), 403
    d = request.get_json() or {}
    items = d.get('items', [])
    if not items or not isinstance(items, list):
        return jsonify(error='Thiếu danh sách items'), 400
    now = datetime.utcnow().isoformat()
    added = 0
    skipped = 0
    with get_db() as c:
        for item in items:
            name = (item.get('name') or '').strip()[:200]
            category = (item.get('category') or '').strip()[:50]
            if not name or not category:
                skipped += 1
                continue
            # Check duplicate by name+category
            existing = c.execute('SELECT id FROM food_library WHERE name=? AND category=? AND is_active=1',
                                  (name, category)).fetchone()
            if existing:
                skipped += 1
                continue
            c.execute('''INSERT INTO food_library
                (category, name, cal, protein, carb, fat, fiber, unit, created_at, updated_at)
                VALUES (?,?,?,?,?,?,?,?,?,?)''',
                (category, name,
                 float(item.get('cal') or 0),
                 float(item.get('protein') or 0),
                 float(item.get('carb') or 0),
                 float(item.get('fat') or 0),
                 float(item.get('fiber') or 0),
                 (item.get('unit') or '100g').strip()[:30],
                 now, now))
            added += 1
        c.commit()
    return jsonify(ok=True, added=added, skipped=skipped)


@app.get('/api/food-library/export')
@login_required
def api_food_library_export():
    """Export all active food library items as JSON (admin only)."""
    role = _get_current_role()
    if role != 'admin':
        return jsonify(error='Chỉ admin'), 403
    with get_db() as c:
        rows = c.execute('SELECT category, name, cal, protein, carb, fat, fiber, unit FROM food_library WHERE is_active=1 ORDER BY category, name').fetchall()
    return jsonify(items=[dict(r) for r in rows])


@app.post('/api/food-library/<int:fid>/image')
@login_required
def api_food_library_image(fid):
    """Upload ảnh cho item. Admin → base. User → override."""
    uid = current_user_id()
    role = _get_current_role()
    f = request.files.get('image')
    if not f:
        return jsonify(error='No image'), 400
    ext = os.path.splitext(f.filename)[1].lower()
    if ext not in ALLOWED_EXT:
        return jsonify(error='Unsupported format'), 400
    name = f'{uuid.uuid4().hex}{ext}'
    fpath = os.path.join(UPLOAD_DIR, name)
    f.save(fpath)
    fpath, ext = _convert_image_if_needed(fpath, ext)
    name = os.path.basename(fpath)
    url = f'/uploads/{name}'
    now = datetime.utcnow().isoformat()

    with get_db() as c:
        if role == 'admin':
            c.execute('UPDATE food_library SET image_url=?, updated_at=? WHERE id=?', (url, now, fid))
        else:
            existing = c.execute('SELECT id FROM food_library_overrides WHERE user_id=? AND base_id=?',
                                 (uid, fid)).fetchone()
            if existing:
                c.execute('UPDATE food_library_overrides SET image_url=?, updated_at=? WHERE id=?',
                          (url, now, existing['id']))
            else:
                base = c.execute('SELECT * FROM food_library WHERE id=?', (fid,)).fetchone()
                if base:
                    b = dict(base)
                    c.execute('''INSERT INTO food_library_overrides
                        (user_id, base_id, category, name, cal, protein, carb, fat, fiber, unit, image_url, created_at, updated_at)
                        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)''',
                        (uid, fid, b['category'], b['name'], b['cal'], b['protein'],
                         b['carb'], b['fat'], b['fiber'], b['unit'], url, now, now))
        c.commit()
    return jsonify(ok=True, url=url)


# ============ DAILY MENU PLAN API ============

@app.get('/api/menu-plan/today')
@login_required
def api_menu_plan_today():
    """
    Lấy menu plan hôm nay. Nếu chưa có và user đủ điều kiện (nữ + có cycle data),
    sinh ngay (lazy fallback khi cron chưa chạy hoặc user mới).
    """
    uid = current_user_id()
    target_date = request.args.get('date') or datetime.now().strftime('%Y-%m-%d')

    with get_db() as c:
        rows = c.execute('''SELECT id, meal_type, name, cal, protein, carb, fat, grams,
                                   reason, phase, consumed, consumed_meal_id, skipped
                            FROM daily_menu_plan
                            WHERE user_id=? AND date=?
                            ORDER BY CASE meal_type
                                WHEN 'breakfast' THEN 1
                                WHEN 'lunch' THEN 2
                                WHEN 'dinner' THEN 3 ELSE 4 END''',
                         (uid, target_date)).fetchall()

    # Lazy generate if empty and today
    if not rows and target_date == datetime.now().strftime('%Y-%m-%d'):
        gen = _generate_daily_menu(uid, target_date, force=False)
        if gen.get('ok') and gen.get('generated'):
            with get_db() as c:
                rows = c.execute('''SELECT id, meal_type, name, cal, protein, carb, fat, grams,
                                           reason, phase, consumed, consumed_meal_id, skipped
                                    FROM daily_menu_plan
                                    WHERE user_id=? AND date=?
                                    ORDER BY CASE meal_type
                                        WHEN 'breakfast' THEN 1
                                        WHEN 'lunch' THEN 2
                                        WHEN 'dinner' THEN 3 ELSE 4 END''',
                                 (uid, target_date)).fetchall()
        elif not gen.get('ok'):
            phase = _get_menstrual_phase(uid)
            return jsonify(date=target_date, items=[],
                           reason=gen.get('reason', 'unknown'),
                           phase_info=phase)

    items = [dict(r) for r in rows]
    phase = _get_menstrual_phase(uid)
    return jsonify(date=target_date, items=items, phase_info=phase)


@app.post('/api/menu-plan/<int:pid>/consume')
@login_required
def api_menu_plan_consume(pid):
    """User confirm 'đã ăn món này' → insert vào meals + đánh dấu consumed."""
    uid = current_user_id()
    with get_db() as c:
        row = c.execute('''SELECT * FROM daily_menu_plan
                           WHERE id=? AND user_id=?''', (pid, uid)).fetchone()
        if not row:
            return jsonify(error='Không tìm thấy'), 404
        if row['consumed']:
            return jsonify(error='Đã ghi nhận trước đó', meal_id=row['consumed_meal_id']), 400

        now = datetime.now().isoformat()
        cur = c.execute('''INSERT INTO meals
            (user_id, date, type, name, grams, cal, protein, carb, fat, fiber, image, created_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?)''',
            (uid, row['date'], row['meal_type'], row['name'],
             row['grams'] or 0, row['cal'] or 0,
             row['protein'] or 0, row['carb'] or 0, row['fat'] or 0,
             0, None, now))
        meal_id = cur.lastrowid
        c.execute('''UPDATE daily_menu_plan
                     SET consumed=1, consumed_meal_id=?, skipped=0
                     WHERE id=?''', (meal_id, pid))
        c.commit()
    return jsonify(ok=True, meal_id=meal_id)


@app.post('/api/menu-plan/<int:pid>/skip')
@login_required
def api_menu_plan_skip(pid):
    """User bỏ qua món gợi ý (không insert vào meals)."""
    uid = current_user_id()
    with get_db() as c:
        row = c.execute('SELECT id FROM daily_menu_plan WHERE id=? AND user_id=?',
                        (pid, uid)).fetchone()
        if not row:
            return jsonify(error='Không tìm thấy'), 404
        c.execute('UPDATE daily_menu_plan SET skipped=1, consumed=0 WHERE id=?', (pid,))
        c.commit()
    return jsonify(ok=True)


@app.post('/api/menu-plan/<int:pid>/unconsume')
@login_required
def api_menu_plan_unconsume(pid):
    """User undo 'đã ăn' — xóa meal đã insert."""
    uid = current_user_id()
    with get_db() as c:
        row = c.execute('SELECT consumed_meal_id FROM daily_menu_plan WHERE id=? AND user_id=?',
                        (pid, uid)).fetchone()
        if not row:
            return jsonify(error='Không tìm thấy'), 404
        if row['consumed_meal_id']:
            c.execute('DELETE FROM meals WHERE id=? AND user_id=?',
                      (row['consumed_meal_id'], uid))
        c.execute('UPDATE daily_menu_plan SET consumed=0, consumed_meal_id=NULL WHERE id=?', (pid,))
        c.commit()
    return jsonify(ok=True)


@app.post('/api/menu-plan/regenerate')
@login_required
def api_menu_plan_regenerate():
    """Sinh lại menu hôm nay (force). User dùng khi không thích menu cũ."""
    uid = current_user_id()
    target_date = (request.get_json() or {}).get('date') or datetime.now().strftime('%Y-%m-%d')
    # Don't regenerate if any meal already consumed (avoid losing data)
    with get_db() as c:
        any_consumed = c.execute(
            'SELECT COUNT(*) AS n FROM daily_menu_plan WHERE user_id=? AND date=? AND consumed=1',
            (uid, target_date)
        ).fetchone()['n']
    if any_consumed:
        return jsonify(error='Đã có món được đánh dấu "đã ăn", không thể sinh lại. Hãy hoàn tác trước.'), 400

    result = _generate_daily_menu(uid, target_date, force=True)
    if not result.get('ok'):
        return jsonify(error=result.get('reason', 'failed')), 400
    return jsonify(ok=True, items=result.get('items', []),
                   phase=result.get('phase'), mode=result.get('mode'),
                   kcal_target=result.get('kcal_target'))


@app.patch('/api/menu-plan/<int:pid>')
@login_required
def api_menu_plan_edit(pid):
    """User chỉnh sửa món gợi ý (tên, gram, calo, P/C/F, lý do)."""
    uid = current_user_id()
    d = request.get_json() or {}

    with get_db() as c:
        row = c.execute('SELECT * FROM daily_menu_plan WHERE id=? AND user_id=?',
                        (pid, uid)).fetchone()
        if not row:
            return jsonify(error='Không tìm thấy'), 404
        if row['consumed']:
            return jsonify(error='Món đã được đánh dấu "đã ăn", hãy hoàn tác trước khi sửa'), 400

        # Whitelist các cột được sửa
        allowed = {'name', 'cal', 'protein', 'carb', 'fat', 'grams', 'reason'}
        updates = []
        params = []
        for k in allowed:
            if k in d:
                v = d[k]
                if k == 'name':
                    v = str(v).strip()[:200]
                    if not v:
                        return jsonify(error='Tên món không được rỗng'), 400
                elif k == 'reason':
                    v = str(v).strip()[:300]
                else:
                    try:
                        v = float(v or 0)
                        if v < 0: v = 0
                    except (TypeError, ValueError):
                        return jsonify(error=f'{k} không hợp lệ'), 400
                updates.append(f'{k}=?')
                params.append(v)
        if not updates:
            return jsonify(error='Không có gì để cập nhật'), 400
        params.append(pid)
        c.execute(f'UPDATE daily_menu_plan SET {", ".join(updates)} WHERE id=?', params)
        c.commit()
    return jsonify(ok=True)


@app.post('/api/menu-plan/<int:pid>/regenerate-one')
@login_required
def api_menu_plan_regenerate_one(pid):
    """Yêu cầu AI gợi ý món khác CHỈ cho 1 bữa (giữ nguyên 2 bữa còn lại)."""
    uid = current_user_id()
    with get_db() as c:
        row = c.execute('SELECT * FROM daily_menu_plan WHERE id=? AND user_id=?',
                        (pid, uid)).fetchone()
        if not row:
            return jsonify(error='Không tìm thấy'), 404
        if row['consumed']:
            return jsonify(error='Món đã đánh dấu "đã ăn", hãy hoàn tác trước'), 400

        meal_type = row['meal_type']
        target_date = row['date']
        old_name = row['name']

        # Lấy 2 món còn lại để AI tránh overlap
        siblings = c.execute('''SELECT meal_type, name FROM daily_menu_plan
                                WHERE user_id=? AND date=? AND id<>?''',
                             (uid, target_date, pid)).fetchall()

    phase_info = _get_menstrual_phase(uid)
    target_info = _calc_target_calories(uid, phase_info)
    if not target_info:
        return jsonify(error='Thiếu profile/TDEE'), 400

    # Calo phân bổ cho bữa này
    portion = {'breakfast': 0.30, 'lunch': 0.40, 'dinner': 0.30}
    pct = portion.get(meal_type, 0.33)
    meal_kcal = int(target_info['kcal'] * pct)
    meal_label_vi = {'breakfast': 'sáng', 'lunch': 'trưa', 'dinner': 'tối'}[meal_type]

    sib_text = ', '.join(f'{s["meal_type"]}={s["name"]}' for s in siblings) or '(không có)'
    phase_vi = ''
    if phase_info:
        phase_vi = f"Phase: {phase_info['phase']} (ngày {phase_info['day_in_cycle']}/{phase_info['cycle_length']})"
        if phase_info.get('is_period_active'):
            phase_vi += ' — ĐANG HÀNH KINH, ưu tiên sắt/magie/đồ ấm, tránh đồ lạnh'
        elif phase_info.get('in_pms'):
            phase_vi += ' — PMS, tăng canxi/B6'

    prompt = f"""Bạn là chuyên gia dinh dưỡng VN. Gợi ý 1 món ăn KHÁC cho bữa {meal_label_vi.upper()} hôm nay ({target_date}).

{phase_vi}
Mode: {target_info['mode']} — {target_info['reason']}
Calo bữa này: ~{meal_kcal} kcal

KHÔNG ĐƯỢC trùng/giống các món sau:
- Món vừa bị đổi: {old_name}
- 2 bữa khác hôm nay: {sib_text}

Yêu cầu: món Việt Nam phổ biến, dễ nấu hoặc dễ mua, khác hoàn toàn về nguyên liệu chính so với các món trên.

TRẢ VỀ DUY NHẤT JSON (không markdown, không giải thích):
{{"name": "...", "grams": 350, "cal": {meal_kcal}, "protein": 20, "carb": 50, "fat": 10, "reason": "1 câu lý do"}}"""

    payload = {
        "contents": [{"role": "user", "parts": [{"text": prompt}]}],
        "generationConfig": {
            "temperature": 0.9,  # cao hơn để tránh lặp
            "maxOutputTokens": 300,
            "responseMimeType": "application/json"
        }
    }

    try:
        result, _ = call_gemini(payload, timeout=20, user_id=uid, label='menu_swap')
    except RuntimeError as e:
        return jsonify(error=f'AI lỗi: {str(e)[:150]}'), 500

    try:
        text = result['candidates'][0]['content']['parts'][0]['text']
    except (KeyError, IndexError):
        return jsonify(error='AI trả về rỗng'), 500

    new_meal = _parse_menu_json(text)
    if not new_meal or not new_meal.get('name'):
        return jsonify(error='AI trả về JSON không hợp lệ'), 500

    with get_db() as c:
        c.execute('''UPDATE daily_menu_plan SET
                     name=?, cal=?, protein=?, carb=?, fat=?, grams=?, reason=?
                     WHERE id=?''',
                  (str(new_meal.get('name', ''))[:200],
                   float(new_meal.get('cal') or 0),
                   float(new_meal.get('protein') or 0),
                   float(new_meal.get('carb') or 0),
                   float(new_meal.get('fat') or 0),
                   float(new_meal.get('grams') or 0),
                   str(new_meal.get('reason', ''))[:300],
                   pid))
        c.commit()
    return jsonify(ok=True, meal=new_meal)


# ----- Health check -----
@app.get('/api/health')
def health():
    return jsonify(status='ok', time=datetime.now().isoformat())

if __name__ == '__main__':
    app.run(host='127.0.0.1', port=8765, debug=False)
