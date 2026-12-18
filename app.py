"""دفتر مهلة — موقع مستقل: الشركاء ورؤوس أموالهم، وعملاء كل شريك، والسداد.

الأدوار:
  admin   صاحب الدفتر: يرى كل شيء ويعدّل كل شيء.
  partner الشريك: يطّلع على صفحته وعملائه فقط، ولا يعدّل شيئًا.
"""
import json
import re
import os
import secrets
import threading
import time
from datetime import datetime, timedelta, timezone
from functools import wraps

from flask import (Flask, Response, abort, current_app, jsonify, redirect, render_template,
                   request, session, url_for)
from flask_sqlalchemy import SQLAlchemy
from werkzeug.security import check_password_hash, generate_password_hash

BASE = os.path.dirname(os.path.abspath(__file__))
db = SQLAlchemy()

DEFAULT_RATE = 30.0
MAX_BOND_BYTES = 6 * 1024 * 1024
BOND_TYPES = {"image/jpeg", "image/png", "image/webp", "image/heic", "image/heif", "application/pdf"}


# ---------------------------------------------------------------- models
class User(db.Model):
    id = db.Column(db.Integer, primary_key=True)
    username = db.Column(db.String(80), unique=True, nullable=False)
    password_hash = db.Column(db.String(255), nullable=False)
    role = db.Column(db.String(20), nullable=False)  # admin | partner
    partner_id = db.Column(db.Integer, db.ForeignKey("partner.id"), nullable=True)

    def set_password(self, pw):
        self.password_hash = generate_password_hash(pw)

    def check_password(self, pw):
        return check_password_hash(self.password_hash, pw)


class Partner(db.Model):
    id = db.Column(db.Integer, primary_key=True)
    name = db.Column(db.String(120), default="")
    capital = db.Column(db.Float, nullable=True)
    order = db.Column(db.Integer, default=0)
    view_token = db.Column(db.String(40), nullable=True, unique=True)  # رابط صفحة الشريك


class Client(db.Model):
    id = db.Column(db.Integer, primary_key=True)
    # العملاء في صندوق مشترك واحد: partner_id فارغ (بقي العمود لنقل البيانات القديمة فقط)
    partner_id = db.Column(db.Integer, db.ForeignKey("partner.id"), nullable=True, index=True)
    slot = db.Column(db.Integer, nullable=False)
    name = db.Column(db.String(160), default="")
    nid = db.Column(db.String(40), default="")
    taken = db.Column(db.Float, nullable=True)
    due = db.Column(db.Float, nullable=True)
    rate = db.Column(db.Float, nullable=True)
    phone = db.Column(db.String(40), default="")
    paid = db.Column(db.Boolean, default=False)
    bond = db.deferred(db.Column(db.LargeBinary, nullable=True))
    bond_type = db.Column(db.String(60), nullable=True)
    bond_no = db.Column(db.String(60), nullable=True)  # رقم السند
    due_date = db.Column(db.String(10), nullable=True)  # تاريخ السداد YYYY-MM-DD
    fee = db.Column(db.Float, nullable=True)  # صافي رسم السند على الصندوق (يُخصم من الربح قبل القسمة)
    __table_args__ = (db.UniqueConstraint("partner_id", "slot"),)


class Expense(db.Model):
    """مصروف على الصندوق: يُدفع الآن، ويرجع منه (back) لاحقًا. الصافي (amount-back) يُخصم من الربح قبل القسمة."""
    id = db.Column(db.Integer, primary_key=True)
    at = db.Column(db.String(10), nullable=False)  # YYYY-MM-DD
    kind = db.Column(db.String(20), default="first")  # first: دفعة أولى (تابي) | other
    amount = db.Column(db.Float, nullable=False, default=0)
    back = db.Column(db.Float, nullable=False, default=0)
    returned = db.Column(db.Boolean, default=False)
    note = db.Column(db.String(200), default="")


EXP_KINDS = {"first", "bond", "other"}

TABBY_PCT, TABBY_FIXED, TABBY_VAT = 0.0699, 1.5, 0.15  # عمولة تابي على التاجر + الضريبة على العمولة


class TabbyOp(db.Model):
    """عملية بيع بطاقات عبر تابي: ندفع البطاقات والدفعة الأولى، وتحوّل تابي الرابط ناقص العمولة يوم الاثنين التالي."""
    id = db.Column(db.Integer, primary_key=True)
    at = db.Column(db.String(10), nullable=False)
    note = db.Column(db.String(160), default="")
    cards = db.Column(db.Float, nullable=False, default=0)   # تكلفة البطاقات
    link = db.Column(db.Float, nullable=False, default=0)    # مبلغ رابط الدفع
    months = db.Column(db.Integer, nullable=False, default=4)
    first = db.Column(db.Float, nullable=False, default=0)   # الدفعة الأولى التي ندفعها عن العميل
    received = db.Column(db.Boolean, default=False)
    provider = db.Column(db.String(10), default="tabby")  # tabby أو tamara


class Withdrawal(db.Model):
    """سحب من الحساب: ربح سحبته لنفسي، أو ربح وزّعته على الشركاء."""
    id = db.Column(db.Integer, primary_key=True)
    at = db.Column(db.String(10), nullable=False)
    who = db.Column(db.String(10), nullable=False, default="me")  # me أو partners
    amount = db.Column(db.Float, nullable=False, default=0)
    note = db.Column(db.String(200), default="")


def draw_json(w):
    return {"id": w.id, "at": w.at, "who": w.who, "amount": w.amount, "note": w.note or ""}


class TabbyPayout(db.Model):
    """عائد تحويل تابي الفعلي (يوم الاثنين): للمطابقة مع المتوقع."""
    id = db.Column(db.Integer, primary_key=True)
    at = db.Column(db.String(10), nullable=False)
    amount = db.Column(db.Float, nullable=False, default=0)
    note = db.Column(db.String(200), default="")


def payout_json(p):
    return {"id": p.id, "at": p.at, "amount": p.amount, "note": p.note or ""}


def tabby_fee(link):
    return round(((link or 0) * TABBY_PCT + TABBY_FIXED) * (1 + TABBY_VAT), 2) if link else 0.0


def tabby_payday(at):
    try:
        d = datetime.strptime(at, "%Y-%m-%d")
    except (TypeError, ValueError):
        return None
    return (d + timedelta(days=7 - d.weekday())).strftime("%Y-%m-%d")


def tabby_json(t):
    fee = tabby_fee(t.link)
    payout = round((t.link or 0) - fee, 2)
    return {"id": t.id, "at": t.at, "note": t.note or "", "cards": t.cards, "link": t.link, "months": t.months,
            "first": t.first, "received": bool(t.received), "provider": t.provider or "tabby", "fee": fee, "payout": payout,
            "out": round((t.cards or 0) + (t.first or 0), 2), "profit": round(payout - (t.cards or 0) - (t.first or 0), 2),
            "payday": tabby_payday(t.at)}


def expense_json(e):
    return {"id": e.id, "at": e.at, "kind": e.kind, "amount": e.amount, "back": e.back,
            "returned": bool(e.returned), "note": e.note or ""}


class Setting(db.Model):
    key = db.Column(db.String(60), primary_key=True)
    value = db.Column(db.Text)


class PushSub(db.Model):
    """اشتراك جهاز شريك في الإشعارات."""
    id = db.Column(db.Integer, primary_key=True)
    partner_id = db.Column(db.Integer, db.ForeignKey("partner.id"), nullable=False, index=True)
    endpoint = db.Column(db.String(700), unique=True, nullable=False)
    p256dh = db.Column(db.String(200), nullable=False)
    auth = db.Column(db.String(100), nullable=False)


class Notice(db.Model):
    """آخر التحديثات التي تظهر للشركاء (بلا أسماء عملاء)."""
    id = db.Column(db.Integer, primary_key=True)
    at = db.Column(db.String(16), nullable=False)  # YYYY-MM-DD HH:MM بتوقيت السعودية
    amount = db.Column(db.Float, nullable=True)
    text = db.Column(db.String(300), default="")


def get_rate():
    s = db.session.get(Setting, "rate")
    try:
        return float(s.value) if s else DEFAULT_RATE
    except (TypeError, ValueError):
        return DEFAULT_RATE


# رسم إنشاء السند في نافذ 75 ريالًا من مال الصندوق، يعود منها 35 مع سداد العميل؛ والصافي 40 مصروف
BOND_FEE, BOND_FEE_CLIENT = 75.0, 35.0
BOND_COST = BOND_FEE - BOND_FEE_CLIENT

DEFAULT_SHARE = 50.0  # نصيب الشريك من الربح، والباقي للتشغيل


def get_share():
    s = db.session.get(Setting, "share")
    try:
        v = float(s.value) if s else DEFAULT_SHARE
        return v if 0 <= v <= 100 else DEFAULT_SHARE
    except (TypeError, ValueError):
        return DEFAULT_SHARE


def due_of(taken, rate):
    if taken is None:
        return None
    return round(taken * (1 + rate / 100), 2)


# ---------------------------------------------------------------- notifications
KSA = timezone(timedelta(hours=3))


def _b64url(b):
    import base64
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def vapid_keys():
    """مفاتيح VAPID للإشعارات: تُنشأ مرة واحدة وتُحفظ في القاعدة."""
    pem, pub = db.session.get(Setting, "vapid_private"), db.session.get(Setting, "vapid_public")
    if pem and pub:
        return pem.value, pub.value
    from cryptography.hazmat.primitives import serialization
    from py_vapid import Vapid02
    v = Vapid02()
    v.generate_keys()
    raw = v.public_key.public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
    try:
        db.session.add(Setting(key="vapid_private", value=v.private_pem().decode()))
        db.session.add(Setting(key="vapid_public", value=_b64url(raw)))
        db.session.commit()
    except Exception:  # عامل آخر سبقنا بإنشائها
        db.session.rollback()
    return db.session.get(Setting, "vapid_private").value, db.session.get(Setting, "vapid_public").value


def _send_pushes(app, jobs, claims_sub):
    """يرسل الإشعارات في الخلفية ويحذف الاشتراكات المنتهية."""
    from py_vapid import Vapid02
    from pywebpush import WebPushException, webpush
    with app.app_context():
        pem, _ = vapid_keys()
        key = Vapid02.from_pem(pem.encode())
        dead = []
        for sub_id, info, payload in jobs:
            try:
                webpush(info, json.dumps(payload, ensure_ascii=False), vapid_private_key=key,
                        vapid_claims={"sub": claims_sub}, ttl=86400, timeout=10)
            except WebPushException as e:
                if e.response is not None and e.response.status_code in (404, 410):
                    dead.append(sub_id)
                else:
                    app.logger.warning("push failed: %s", e)
            except Exception as e:  # لا يُسقط شيئًا
                app.logger.warning("push error: %s", e)
        if dead:
            PushSub.query.filter(PushSub.id.in_(dead)).delete(synchronize_session=False)
            db.session.commit()


def notify_new_client(amount):
    """عند إضافة عميل جديد: يسجّل تحديثًا ويُشعر كل شريك بنصيبه المتوقع من ربحه."""
    if not amount:
        return
    rate, share = get_rate(), get_share()
    total = db.session.query(db.func.coalesce(db.func.sum(Partner.capital), 0)).scalar() or 0
    profit = amount * rate / 100 - BOND_COST
    db.session.add(Notice(at=datetime.now(KSA).strftime("%Y-%m-%d %H:%M"), amount=amount,
                          text=f"عميل جديد في الصندوق بمبلغ {amount:,.0f} ريال"))
    db.session.commit()
    caps = {p.id: (p.capital or 0, p.view_token) for p in Partner.query.all()}
    jobs = []
    for s in PushSub.query.all():
        cap, tok = caps.get(s.partner_id, (0, None))
        mine = profit * share / 100 * (cap / total) if total else 0
        body = f"بمبلغ {amount:,.0f} ريال، ونصيبك المتوقع من ربحه {mine:,.2f} ريال"
        jobs.append((s.id, {"endpoint": s.endpoint, "keys": {"p256dh": s.p256dh, "auth": s.auth}},
                     {"title": "عميل جديد في الصندوق", "body": body, "url": f"/p/{tok}" if tok else "/"}))
    if jobs:
        threading.Thread(target=_send_pushes, daemon=True,
                         args=(current_app._get_current_object(), jobs, request.host_url.rstrip("/"))).start()


# ---------------------------------------------------------------- app
def _local_secret():
    path = os.path.join(BASE, ".secret_key")
    if not os.path.exists(path):
        with open(path, "w") as f:
            f.write(secrets.token_hex(32))
    with open(path) as f:
        return f.read().strip()


def create_app():
    app = Flask(__name__)
    from werkzeug.middleware.proxy_fix import ProxyFix
    app.wsgi_app = ProxyFix(app.wsgi_app, x_for=1, x_proto=1, x_host=1)
    app.config["SECRET_KEY"] = os.environ.get("SECRET_KEY") or _local_secret()
    url = os.environ.get("DATABASE_URL", "sqlite:///" + os.path.join(BASE, "mohla.db"))
    for prefix in ("postgres://", "postgresql://"):
        if url.startswith(prefix):
            url = "postgresql+psycopg://" + url[len(prefix):]
    app.config["SQLALCHEMY_DATABASE_URI"] = url
    app.config["SQLALCHEMY_ENGINE_OPTIONS"] = {"pool_pre_ping": True}
    app.config["SESSION_COOKIE_HTTPONLY"] = True
    app.config["SESSION_COOKIE_SAMESITE"] = "Lax"
    app.config["SESSION_COOKIE_SECURE"] = bool(os.environ.get("RENDER"))
    app.config["PERMANENT_SESSION_LIFETIME"] = timedelta(days=30)
    app.config["MAX_CONTENT_LENGTH"] = MAX_BOND_BYTES + 512 * 1024
    db.init_app(app)
    with app.app_context():
        db.create_all()
        add_missing_columns()
        migrate_pool()
        ensure_admin()
        import_nafith_batch()
        fix_fayez_20261207()
        import_nafith_batch(NAFITH_BATCH_2, "import_nafith_20261207b")
        apply_bond_fee_20261207()
        set_due_dates_20261207()
        import_tabby_20261213()
        import_tabby_20261213(TABBY_BATCH_20261213B, "tabby_20261213b")
        record_payout_20261214()
    register(app)
    return app


def add_missing_columns():
    """يضيف الأعمدة الجديدة لقاعدة بيانات موجودة من قبل."""
    try:
        insp = db.inspect(db.engine)
        for table, adds in (("client", (("bond_no", "VARCHAR(60)"), ("due_date", "VARCHAR(10)"), ("fee", "FLOAT"))),
                            ("partner", (("view_token", "VARCHAR(40)"),)),
                            ("tabby_op", (("provider", "VARCHAR(10)"),))):
            cols = {c["name"] for c in insp.get_columns(table)}
            for name, typ in adds:
                if name not in cols:
                    with db.engine.begin() as con:
                        con.execute(db.text(f"ALTER TABLE {table} ADD COLUMN {name} {typ}"))
    except Exception as e:
        print(f"*** column migration failed: {e} ***", flush=True)


# سندات نافذ (٧ ديسمبر 2026): الاسم، رقم السند، المبلغ، الجوال، تاريخ الاستحقاق إن وُجد
NAFITH_BATCH = [
    ("محمد الشمري", "1006122632281828", 685, "0533526235", None),
    ("عمر اليحي", "1006122632274247", 1985, "0530022299", None),
    ("مصعب قروان", "1004122632233892", 1335, "0504658354", None),
    ("عبدالعزيز عسيري", "1028112632056144", 1985, "0535343126", None),
    ("طارق الخليوي", "1025112631999342", 1300, "0539189059", None),
    ("عبدالله الشمري", "1025112631993123", 1300, "0545452524", None),
    ("فايز الرشيدي", "1024112631971999", 1200, "0536911210", "2026-11-27"),
]


def _norm_name(s):
    s = re.sub(r"[\u064B-\u0652\u0640]", "", s or "")
    s = s.replace("أ", "ا").replace("إ", "ا").replace("آ", "ا").replace("ة", "ه").replace("ى", "ي")
    return re.sub(r"\s+", "", s)


NAFITH_BATCH_2 = [
    ("مهند الحميد", "1007122632310612", 1985, "0508129478", None),
]


def import_nafith_batch(batch=None, key="import_nafith_20261207"):
    """مرة واحدة لكل دفعة: يسجّل عملاء سندات نافذ أو يكمل بياناتهم دون تكرار."""
    batch = NAFITH_BATCH if batch is None else batch
    if db.session.get(Setting, key):
        return
    try:  # حجز المفتاح أولًا حتى لا يكرر عاملان الاستيراد معًا
        db.session.add(Setting(key=key, value="1"))
        db.session.commit()
    except Exception:
        db.session.rollback()
        return
    try:
        pool = Client.query.filter(Client.partner_id.is_(None)).all()
        for name, bond_no, amount, phone, due_date in batch:
            c = next((x for x in pool if (x.bond_no or "").strip() == bond_no), None)
            if c is None:
                c = next((x for x in pool if x.name and _norm_name(x.name) == _norm_name(name)), None)
            if c is None:
                top = max([x.slot for x in pool] or [0])
                c = Client(partner_id=None, slot=top + 1, name=name, paid=False)
                db.session.add(c)
                pool.append(c)
            if not (c.name or "").strip():
                c.name = name
            c.bond_no, c.phone = bond_no, phone
            if due_date and not c.due_date:
                c.due_date = due_date
            if c.taken is None and c.due is None:
                c.due = float(amount)  # مبلغ السند؛ يُعاد حسابه إذا أُدخل المأخوذ
        db.session.commit()
    except Exception as e:
        db.session.rollback()
        db.session.query(Setting).filter_by(key=key).delete()
        db.session.commit()
        print(f"*** nafith import failed: {e} ***", flush=True)


def fix_fayez_20261207():
    """مرة واحدة: فايز الرشيدي، الأولى أخذ 1000 وسدّد 1200، والثانية أخذ 2000 والسداد 2600."""
    key = "fix_fayez_20261207"
    if db.session.get(Setting, key):
        return
    try:
        db.session.add(Setting(key=key, value="1"))
        db.session.commit()
    except Exception:
        db.session.rollback()
        return
    try:
        pool = Client.query.filter(Client.partner_id.is_(None)).all()
        first = next((x for x in pool if (x.bond_no or "").strip() == "1024112631971999"), None)
        if first is None:
            first = next((x for x in pool if _norm_name(x.name) == _norm_name("فايز الرشيدي")), None)
        if first is None:
            first = Client(partner_id=None, slot=max([x.slot for x in pool] or [0]) + 1, name="فايز الرشيدي",
                           phone="0536911210", bond_no="1024112631971999", due_date="2026-11-27")
            db.session.add(first)
            pool.append(first)
        first.taken, first.due, first.rate, first.paid = 1000.0, 1200.0, 20.0, True
        rate = 30.0
        second = Client(partner_id=None, slot=max(x.slot for x in pool) + 1, name="فايز الرشيدي",
                        phone=first.phone or "0536911210", taken=2000.0, due=2600.0, rate=rate, paid=False)
        db.session.add(second)
        db.session.add(Notice(at=datetime.now(KSA).strftime("%Y-%m-%d %H:%M"), amount=2000.0,
                              text="عميل جديد في الصندوق بمبلغ 2,000 ريال"))
        db.session.commit()
    except Exception as e:
        db.session.rollback()
        db.session.query(Setting).filter_by(key=key).delete()
        db.session.commit()
        print(f"*** fayez fix failed: {e} ***", flush=True)


def apply_bond_fee_20261207():
    """مرة واحدة: رسم السند من مال الصندوق على العملاء الحاليين غير المسدَّدين."""
    key = "bond_fee_20261207"
    if db.session.get(Setting, key):
        return
    try:
        db.session.add(Setting(key=key, value="1"))
        db.session.commit()
    except Exception:
        db.session.rollback()
        return
    try:
        for c in Client.query.filter(Client.partner_id.is_(None)):
            if (c.name or c.taken or c.due) and not c.paid and c.fee is None:
                c.fee = BOND_COST
        db.session.commit()
    except Exception as e:
        db.session.rollback()
        db.session.query(Setting).filter_by(key=key).delete()
        db.session.commit()
        print(f"*** bond fee migration failed: {e} ***", flush=True)


def set_due_dates_20261207():
    """مرة واحدة: السداد يوم 27 ديسمبر، إلا فايز ومهند وطارق ففي 1 يناير (للعملاء غير المسدِّدين)."""
    key = "due_dates_20261207"
    if db.session.get(Setting, key):
        return
    try:
        db.session.add(Setting(key=key, value="1"))
        db.session.commit()
    except Exception:
        db.session.rollback()
        return
    try:
        first = {_norm_name(n) for n in ("فايز الرشيدي", "مهند الحميد", "طارق الخليوي")}
        late_m = {_norm_name(n) for n in ("محمد الشمري", "عمر اليحي", "مصعب قروان", "عبدالعزيز عسيري", "عبدالله الشمري")}
        for c in Client.query.filter(Client.partner_id.is_(None), Client.paid.isnot(True)):
            k = _norm_name(c.name)
            if k in first:
                c.due_date = "2027-01-01"
            elif k in late_m:
                c.due_date = "2026-12-27"
        db.session.commit()
    except Exception as e:
        db.session.rollback()
        db.session.query(Setting).filter_by(key=key).delete()
        db.session.commit()
        print(f"*** due dates migration failed: {e} ***", flush=True)


# عمليات تابي الأولى: (التاريخ، الجوال، البطاقات، الرابط، الأشهر، الدفعة الأولى المدفوعة فعلًا)
TABBY_BATCH_20261213 = [
    ("2026-12-12", "0567407776", 500, 979, 4, 247.57),
    ("2026-12-12", "0557021982", 500, 979, 12, 95.23),
    ("2026-12-13", "0504581808", 500, 979, 4, 247.57),
]
TABBY_BATCH_20261213B = [("2026-12-13", "0559789105", 2000, 2600, 12, 255.67)]


def import_tabby_20261213(batch=None, key="tabby_20261213"):
    """مرة واحدة: يسجّل عمليات تابي (دون تكرار إن سُجّلت يدويًا بنفس الجوال)."""
    if db.session.get(Setting, key):
        return
    try:
        db.session.add(Setting(key=key, value="1"))
        db.session.commit()
    except Exception:
        db.session.rollback()
        return
    try:
        have = {t.note for t in TabbyOp.query}
        for at, phone, cards, link, months, first in (batch or TABBY_BATCH_20261213):
            if phone in have:
                continue
            db.session.add(TabbyOp(at=at, note=phone, cards=cards, link=link, months=months, first=first, received=False))
        db.session.commit()
    except Exception as e:
        db.session.rollback()
        db.session.query(Setting).filter_by(key=key).delete()
        db.session.commit()
        print(f"*** tabby import failed: {e} ***", flush=True)


def record_payout_20261214():
    """مرة واحدة: عائد تابي يوم الاثنين 14 ديسمبر (5,174.26)، وتأشير عمليات ذلك الاثنين بأنها وصلت."""
    key = "tabby_payout_20261214"
    if db.session.get(Setting, key):
        return
    try:
        db.session.add(Setting(key=key, value="1"))
        db.session.commit()
    except Exception:
        db.session.rollback()
        return
    try:
        if not TabbyPayout.query.filter_by(at="2026-12-14").first():
            db.session.add(TabbyPayout(at="2026-12-14", amount=5174.26,
                                       note="يشمل صفقة خامسة (رابط 100، دفعتها الأولى 25) غير محسوبة في العمليات"))
        for t in TabbyOp.query:
            if tabby_payday(t.at) == "2026-12-14":
                t.received = True
        db.session.commit()
    except Exception as e:
        db.session.rollback()
        db.session.query(Setting).filter_by(key=key).delete()
        db.session.commit()
        print(f"*** tabby payout record failed: {e} ***", flush=True)


def migrate_pool():
    """مرة واحدة: يجمع عملاء كل الشركاء في صندوق واحد مشترك."""
    if db.session.get(Setting, "pooled"):
        return
    db.session.remove()
    try:
        _make_partner_nullable()
        _pool_clients()
    except Exception as e:  # لا يوقف تشغيل الموقع إذا فشل النقل
        db.session.rollback()
        print(f"*** pool migration failed: {e} ***", flush=True)


def _make_partner_nullable():
    name = db.engine.dialect.name
    with db.engine.begin() as con:
        if name == "postgresql":
            con.execute(db.text("ALTER TABLE client ALTER COLUMN partner_id DROP NOT NULL"))
        elif name == "sqlite":
            cols = con.execute(db.text("PRAGMA table_info(client)")).fetchall()
            if any(c[1] == "partner_id" and c[3] for c in cols):
                names = ", ".join(c[1] for c in cols)
                con.execute(db.text("ALTER TABLE client RENAME TO client_old"))
                for ix in con.execute(db.text("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='client_old' AND sql IS NOT NULL")).fetchall():
                    con.execute(db.text(f'DROP INDEX "{ix[0]}"'))
                Client.__table__.create(con)
                con.execute(db.text(f"INSERT INTO client ({names}) SELECT {names} FROM client_old"))
                con.execute(db.text("DROP TABLE client_old"))


def _pool_clients():
    olds = (Client.query.outerjoin(Partner, Client.partner_id == Partner.id)
            .order_by(Partner.order, Client.partner_id, Client.slot).all())
    for c in olds:  # أرقام مؤقتة لتجنب التعارض
        c.slot = 100000 + c.id
    db.session.flush()
    for i, c in enumerate(olds, 1):
        c.partner_id = None
        c.slot = i
    db.session.merge(Setting(key="pooled", value="1"))
    db.session.commit()


def pool_stats():
    """أرقام الصندوق. الربح الإجمالي لا يُحسب قبل معرفة المأخوذ، ورسوم السندات بند مستقل يُخصم منه."""
    taken = due = paid_due = out_taken = gross = gross_paid = fees = paid_fees = 0.0
    n = bonds = bonds_paid = 0
    for c in Client.query.filter(Client.partner_id.is_(None)):
        if not (c.name or c.taken or c.due):
            continue
        n += 1
        t, d = c.taken or 0, c.due or 0
        taken += t; due += d
        g = (d - t) if c.taken is not None else 0
        gross += g
        if c.fee is not None:
            bonds += 1; fees += c.fee
        if c.paid:
            paid_due += d; gross_paid += g
            if c.fee is not None:
                bonds_paid += 1; paid_fees += c.fee
        else:
            out_taken += t
    ex_amt = ex_back = ex_back_done = 0.0
    for e in Expense.query:
        ex_amt += e.amount or 0
        ex_back += e.back or 0
        if e.returned:
            ex_back_done += e.back or 0
    ex_net = ex_amt - ex_back
    tb_profit = tb_coll = tb_out = tb_wait = 0.0
    tb_n = 0
    for t in TabbyOp.query:
        j = tabby_json(t)
        tb_n += 1
        tb_profit += j["profit"]
        if t.received:
            tb_coll += j["profit"]
        else:
            tb_out += j["out"]; tb_wait += j["payout"]
    return {"tabby_n": tb_n, "tabby_profit": tb_profit, "tabby_collected": tb_coll, "tabby_out": tb_out, "tabby_wait": tb_wait,"n": n, "taken": taken, "due": due, "paid": paid_due, "outstanding": out_taken,
            "gross": gross, "fees": fees + ex_net, "bond_fees": fees, "profit": gross - fees - ex_net + tb_profit,
            "profit_collected": gross_paid - paid_fees - ex_net + tb_coll,
            "ex_amount": ex_amt, "ex_back": ex_back_done, "ex_wait": ex_back - ex_back_done, "ex_net": ex_net,
            "ex_out": ex_amt - ex_back_done,
            "bonds": bonds, "fee_paid": bonds * BOND_FEE, "fee_back": bonds_paid * BOND_FEE_CLIENT,
            "fee_wait": (bonds - bonds_paid) * BOND_FEE_CLIENT}


def partner_figures(p):
    """أرقام الشريك وحده: محسوبة على نسبته من مجموع رأس المال."""
    total = db.session.query(db.func.coalesce(db.func.sum(Partner.capital), 0)).scalar() or 0
    ps, share = pool_stats(), get_share()
    cap = p.capital or 0
    pct = (cap / total) if total else 0
    return {
        "name": p.name or "", "capital": cap, "pct": round(pct * 100, 1),
        "deployed": round((ps["outstanding"] + ps["ex_out"] + ps["tabby_out"]) * pct, 2),
        "share_gross": round((ps["gross"] + ps["tabby_profit"]) * share / 100 * pct, 2),
        "deployed_tabby": round(ps["tabby_out"] * pct, 2),
        "share_fees": round(ps["fees"] * share / 100 * pct, 2),
        "share_expected": round(ps["profit"] * share / 100 * pct, 2),
        "share_collected": round(ps["profit_collected"] * share / 100 * pct, 2),
    }


def ensure_admin():
    if User.query.filter_by(role="admin").first():
        return
    pw = os.environ.get("ADMIN_PASSWORD") or secrets.token_urlsafe(9)
    if not os.environ.get("ADMIN_PASSWORD"):
        print(f"*** admin password: {pw} ***", flush=True)
    u = User(username="admin", role="admin")
    u.set_password(pw)
    db.session.add(u)
    try:
        db.session.commit()
    except Exception:
        db.session.rollback()


# ---------------------------------------------------------------- helpers
def current_user():
    uid = session.get("uid")
    return db.session.get(User, uid) if uid else None


def csrf_token():
    if "csrf" not in session:
        session["csrf"] = secrets.token_urlsafe(24)
    return session["csrf"]


def login_required(role=None):
    def deco(fn):
        @wraps(fn)
        def wrapper(*a, **kw):
            u = current_user()
            if not u:
                if request.path.startswith("/api/"):
                    return jsonify(error="login"), 401
                return redirect(url_for("login"))
            if role and u.role != role:
                abort(403)
            if request.method in ("POST", "PUT", "DELETE"):
                if request.headers.get("X-CSRF") != session.get("csrf") and \
                        request.form.get("_csrf") != session.get("csrf"):
                    abort(400)
            request.user = u
            return fn(*a, **kw)
        return wrapper
    return deco


def num(v):
    if v is None or v == "":
        return None
    try:
        f = float(v)
    except (TypeError, ValueError):
        abort(400)
    if f < 0 or f > 1e10:
        abort(400)
    return f


def date_str(v):
    v = ("" if v is None else str(v)).strip()[:10]
    return v if re.fullmatch(r"\d{4}-\d{2}-\d{2}", v) else None


def text(v, n):
    return ("" if v is None else str(v)).strip()[:n]


def mask(v, head, tail):
    v = (v or "").strip()
    if len(v) <= head + tail:
        return "•" * len(v)
    return v[:head] + "•" * (len(v) - head - tail) + v[-tail:]


def client_json(c, partner_view=False):
    d = {"slot": c.slot, "name": c.name or "", "nid": c.nid or "", "taken": c.taken, "due": c.due,
         "rate": c.rate, "phone": c.phone or "", "paid": bool(c.paid), "bond": c.id if c.bond_type else None,
         "bondType": c.bond_type or "", "bondNo": c.bond_no or "", "dueDate": c.due_date or "", "fee": c.fee}
    if partner_view:  # الشريك لا يرى الجوال ولا الهوية كاملة
        d["phone"] = mask(c.phone, 3, 2)
        d["nid"] = mask(c.nid, 0, 4)
    return d


# ---------------------------------------------------------------- routes
def register(app):
    @app.route("/healthz")
    def healthz():
        return "ok"

    @app.route("/login", methods=["GET", "POST"])
    def login():
        err = None
        if request.method == "POST":
            u = User.query.filter_by(username=text(request.form.get("username"), 80).lower()).first()
            if u and u.check_password(request.form.get("password") or ""):
                session.clear()
                session.permanent = True
                session["uid"] = u.id
                return redirect(url_for("home"))
            time.sleep(1)  # يبطّئ تخمين كلمات المرور
            err = "اسم المستخدم أو كلمة المرور غير صحيحة"
        return render_template("login.html", err=err)

    @app.route("/logout")
    def logout():
        session.clear()
        return redirect(url_for("login"))

    @app.route("/")
    @login_required()
    def home():
        u = request.user
        return render_template("app.html", csrf=csrf_token(), role=u.role, username=u.username, rate=get_rate(), share=get_share())

    # ---- state
    @app.route("/api/state")
    @login_required()
    def state():
        u = request.user
        share = get_share()
        total = db.session.query(db.func.coalesce(db.func.sum(Partner.capital), 0)).scalar() or 0
        ps = pool_stats()
        if u.role == "admin":
            partners = Partner.query.all()
            partners.sort(key=lambda p: (-(p.capital or 0), p.order or 0, p.id))  # الأعلى رأس مال أولًا
            accounts = {x.partner_id: x.username for x in User.query.filter(User.partner_id.isnot(None))}
            subs = dict(db.session.query(PushSub.partner_id, db.func.count(PushSub.id)).group_by(PushSub.partner_id).all())
            clients = [client_json(c) for c in Client.query.filter(Client.partner_id.is_(None)).order_by(Client.slot)]
            st = db.session.get(Setting, "stock")
            return jsonify(role="admin", username=u.username, rate=get_rate(), share=share, stock=float(st.value) if st and st.value else 0,
                           total_capital=total, pool=ps, clients=clients,
                           tabby=[tabby_json(t) for t in TabbyOp.query.order_by(TabbyOp.at.desc(), TabbyOp.id.desc())],
                           tabby_payouts=[payout_json(p) for p in TabbyPayout.query.order_by(TabbyPayout.at.desc())],
                           expenses=[expense_json(e) for e in Expense.query.order_by(Expense.at.desc(), Expense.id.desc())],
                           draws=[draw_json(w) for w in Withdrawal.query.order_by(Withdrawal.at.desc(), Withdrawal.id.desc())],
                           partners=[{"id": p.id, "name": p.name or "", "capital": p.capital, "order": p.order,
                                      "account": accounts.get(p.id), "link": p.view_token or "",
                                      "notify": subs.get(p.id, 0)} for p in partners])
        # الشريك: يرى أرقامه هو فقط، محسوبة على نسبته من رأس المال
        p = db.session.get(Partner, u.partner_id) if u.partner_id else None
        if not p:
            return jsonify(role="partner", username=u.username, me=None)
        return jsonify(role="partner", username=u.username, rate=get_rate(), me=partner_figures(p))

    # ---- partners (admin)
    @app.route("/api/partner", methods=["POST"])
    @login_required("admin")
    def partner_add():
        top = db.session.query(db.func.max(Partner.order)).scalar() or 0
        p = Partner(name=text((request.json or {}).get("name"), 120), order=top + 1)
        db.session.add(p)
        db.session.commit()
        return jsonify(id=p.id)

    @app.route("/api/partner/<int:pid>", methods=["PUT", "DELETE"])
    @login_required("admin")
    def partner_edit(pid):
        p = db.session.get(Partner, pid) or abort(404)
        if request.method == "DELETE":
            User.query.filter_by(partner_id=pid, role="partner").delete()
            PushSub.query.filter_by(partner_id=pid).delete()
            db.session.delete(p)
            db.session.commit()
            return jsonify(ok=True)
        d = request.json or {}
        if "name" in d:
            p.name = text(d["name"], 120)
        if "capital" in d:
            p.capital = num(d["capital"])
        db.session.commit()
        return jsonify(ok=True)

    @app.route("/api/partner/<int:pid>/link", methods=["POST"])
    @login_required("admin")
    def partner_link(pid):
        p = db.session.get(Partner, pid) or abort(404)
        if not p.view_token or (request.get_json(silent=True) or {}).get("renew"):
            p.view_token = secrets.token_urlsafe(18)
            db.session.commit()
        return jsonify(link=p.view_token)

    def partner_by_token(token):
        if not token or len(token) < 16:
            abort(404)
        return Partner.query.filter_by(view_token=token).first() or abort(404)

    @app.route("/p/<token>")
    def partner_page(token):
        p = partner_by_token(token)
        notices = Notice.query.order_by(Notice.id.desc()).limit(6).all()
        n_clients = sum(1 for c in Client.query.filter(Client.partner_id.is_(None)) if c.name or c.taken or c.due)
        resp = app.make_response(render_template("partner.html", m=partner_figures(p), rate=get_rate(), share=get_share(),
                                                 token=token, notices=notices, vapid=vapid_keys()[1], n_clients=n_clients))
        resp.headers["X-Robots-Tag"] = "noindex, nofollow"
        resp.headers["Cache-Control"] = "no-store"
        resp.headers["Referrer-Policy"] = "no-referrer"
        return resp

    @app.route("/p/<token>/clients")
    def partner_clients(token):
        """صفحة اختيارية للشريك: العملاء بلا أرقام كاملة ولا واتساب، ونصيبه وحده من ربح كل عميل."""
        p = partner_by_token(token)
        m = partner_figures(p)
        share, pct = get_share(), m["pct"] / 100
        today = datetime.now(KSA).strftime("%Y-%m-%d")
        rows = []
        for c in Client.query.filter(Client.partner_id.is_(None)).order_by(Client.slot):
            if not (c.name or c.taken or c.due):
                continue
            mine = None
            if c.taken is not None and c.due is not None:
                mine = round((c.due - c.taken - (c.fee or 0)) * share / 100 * pct, 2)
            late = not c.paid and bool(c.due_date) and c.due_date < today
            rows.append({"name": c.name or "عميل", "phone": mask(c.phone, 3, 2), "taken": c.taken,
                         "date": c.due_date or "", "paid": bool(c.paid), "late": late, "mine": mine})
        rows.sort(key=lambda r: (r["paid"], not r["late"], r["date"] or "9999"))
        resp = app.make_response(render_template("partner.html", m=m, rate=get_rate(), share=share, token=token,
                                                 notices=[], vapid=vapid_keys()[1], view="clients", rows=rows,
                                                 open_n=sum(1 for r in rows if not r["paid"])))
        resp.headers["X-Robots-Tag"] = "noindex, nofollow"
        resp.headers["Cache-Control"] = "no-store"
        resp.headers["Referrer-Policy"] = "no-referrer"
        return resp

    @app.route("/p/<token>/push", methods=["POST", "DELETE"])
    def partner_push(token):
        p = partner_by_token(token)
        d = request.get_json(silent=True) or {}
        ep = str(d.get("endpoint") or "")
        if not ep.startswith("https://") or len(ep) > 700:
            abort(400)
        s = PushSub.query.filter_by(endpoint=ep).first()
        if request.method == "DELETE":
            if s and s.partner_id == p.id:
                db.session.delete(s)
                db.session.commit()
            return jsonify(ok=True)
        keys = d.get("keys") or {}
        p256, auth = str(keys.get("p256dh") or ""), str(keys.get("auth") or "")
        if not p256 or not auth or len(p256) > 200 or len(auth) > 100:
            abort(400)
        if PushSub.query.filter_by(partner_id=p.id).count() >= 10 and not s:
            abort(429)
        if not s:
            s = PushSub(endpoint=ep)
            db.session.add(s)
        s.partner_id, s.p256dh, s.auth = p.id, p256, auth
        db.session.commit()
        return jsonify(ok=True)

    @app.route("/p/<token>/manifest.json")
    def partner_manifest(token):
        p = partner_by_token(token)
        m = {"name": "سعة الشمال", "short_name": "سعة الشمال", "start_url": f"/p/{token}", "scope": "/",
             "display": "standalone", "dir": "rtl", "lang": "ar", "background_color": "#14213d",
             "theme_color": "#14213d",
             "icons": [{"src": url_for("static", filename="icon-192.png"), "sizes": "192x192", "type": "image/png"},
                       {"src": url_for("static", filename="icon-512.png"), "sizes": "512x512", "type": "image/png"}]}
        resp = Response(json.dumps(m, ensure_ascii=False), mimetype="application/manifest+json")
        resp.headers["Cache-Control"] = "no-store"
        return resp

    @app.route("/sw.js")
    def service_worker():
        resp = app.send_static_file("sw.js")
        resp.headers["Cache-Control"] = "no-cache"
        resp.headers["Service-Worker-Allowed"] = "/"
        return resp

    @app.route("/api/partner/<int:pid>/account", methods=["POST", "DELETE"])
    @login_required("admin")
    def partner_account(pid):
        p = db.session.get(Partner, pid) or abort(404)
        u = User.query.filter_by(partner_id=pid, role="partner").first()
        if request.method == "DELETE":
            if u:
                db.session.delete(u)
                db.session.commit()
            return jsonify(ok=True)
        name = text((request.json or {}).get("username"), 40).lower()
        if not name or not all(ch.isalnum() or ch in "._-" for ch in name):
            return jsonify(error="اسم المستخدم يكون بحروف إنجليزية أو أرقام فقط"), 400
        other = User.query.filter_by(username=name).first()
        if other and (not u or other.id != u.id):
            return jsonify(error="اسم المستخدم مستخدم من قبل"), 400
        pw = ((request.json or {}).get("password") or "").strip()
        if pw and len(pw) < 6:
            return jsonify(error="كلمة المرور 6 أحرف أو أرقام على الأقل"), 400
        if not pw:  # إذا تركها فارغة تُنشأ تلقائيًا
            alphabet = "abcdefghjkmnpqrstuvwxyz23456789"
            pw = "".join(secrets.choice(alphabet) for _ in range(8))
        if not u:
            u = User(role="partner", partner_id=p.id, username=name)
            db.session.add(u)
        u.username = name
        u.set_password(pw)
        db.session.commit()
        return jsonify(username=name, password=pw)

    # ---- clients (admin)
    def pool_client(slot):
        return Client.query.filter(Client.partner_id.is_(None), Client.slot == slot).first()

    @app.route("/api/client/<int:slot>", methods=["PUT"])
    @login_required("admin")
    def client_edit(slot):
        if slot < 1 or slot > 5000:
            abort(404)
        c = pool_client(slot)
        if not c:
            c = Client(partner_id=None, slot=slot)
            db.session.add(c)
        d = request.json or {}
        for f, n in (("name", 160), ("nid", 40), ("phone", 40), ("bond_no", 60)):
            if f in d:
                setattr(c, f, text(d[f], n))
        if "paid" in d:
            c.paid = bool(d["paid"])
        if "fee_on" in d:  # هل على هذا السند رسم توثيق؟
            c.fee = BOND_COST if d["fee_on"] else None
        if "due_date" in d:
            c.due_date = date_str(d["due_date"])
        fresh = False
        if "taken" in d:
            fresh = not c.taken and bool(num(d["taken"]))
            c.taken = num(d["taken"])
            r = get_rate()
            c.rate = r if c.taken is not None else None
            c.due = due_of(c.taken, r)
        db.session.commit()
        if fresh:
            notify_new_client(c.taken)
        return jsonify(client_json(c))

    @app.route("/api/client", methods=["POST"])
    @login_required("admin")
    def client_new():
        d = request.json or {}
        top = db.session.query(db.func.max(Client.slot)).filter(Client.partner_id.is_(None)).scalar() or 0
        c = Client(partner_id=None, slot=top + 1, name=text(d.get("name"), 160), nid=text(d.get("nid"), 40), bond_no=text(d.get("bond_no"), 60), due_date=date_str(d.get("due_date")),
                   phone=text(d.get("phone"), 40), paid=False)
        c.taken = num(d.get("taken"))
        c.fee = BOND_COST
        if c.taken is not None:
            c.rate = get_rate()
            c.due = due_of(c.taken, c.rate)
        db.session.add(c)
        db.session.commit()
        notify_new_client(c.taken)
        return jsonify(client_json(c))

    @app.route("/api/client/<int:slot>/bond", methods=["POST"])
    @login_required("admin")
    def client_bond(slot):
        f = request.files.get("file")
        if not f:
            return jsonify(error="لم يصل الملف"), 400
        data = f.read()
        ctype = (f.mimetype or "").lower()
        if ctype not in BOND_TYPES:
            return jsonify(error="ارفع صورة أو ملف PDF"), 400
        if len(data) > MAX_BOND_BYTES:
            return jsonify(error="الملف أكبر من 6 ميجابايت"), 400
        c = pool_client(slot)
        if not c:
            c = Client(partner_id=None, slot=slot)
            db.session.add(c)
        c.bond, c.bond_type = data, ctype
        db.session.commit()
        return jsonify(client_json(c))

    @app.route("/bond/<int:cid>")
    @login_required()
    def bond(cid):
        c = db.session.get(Client, cid) or abort(404)
        if request.user.role != "admin":
            abort(404)
        if not c.bond:
            abort(404)
        resp = Response(c.bond, mimetype=c.bond_type or "application/octet-stream")
        resp.headers["Cache-Control"] = "private, max-age=86400"
        resp.headers["X-Content-Type-Options"] = "nosniff"
        resp.headers["Content-Disposition"] = "inline"
        return resp

    # ---- rate (admin)
    # ---- expenses (admin)
    def expense_fill(e, d):
        if "kind" in d:
            e.kind = d["kind"] if d["kind"] in EXP_KINDS else "first"
        if "amount" in d:
            e.amount = max(num(d["amount"]) or 0, 0)
        if "back" in d:
            e.back = max(num(d["back"]) or 0, 0)
        e.back = min(e.back or 0, e.amount or 0)
        if "returned" in d:
            e.returned = bool(d["returned"])
        if "note" in d:
            e.note = text(d["note"], 200)
        if "at" in d:
            e.at = date_str(d["at"]) or e.at

    @app.route("/api/expense", methods=["POST"])
    @login_required("admin")
    def expense_new():
        d = request.json or {}
        e = Expense(at=date_str(d.get("at")) or datetime.now(KSA).strftime("%Y-%m-%d"), kind="first", amount=0, back=0, returned=False)
        expense_fill(e, d)
        if not e.amount:
            return jsonify(error="اكتب مبلغ المصروف"), 400
        db.session.add(e)
        db.session.commit()
        return jsonify(expense_json(e))

    @app.route("/api/expense/<int:eid>", methods=["PUT", "DELETE"])
    @login_required("admin")
    def expense_edit(eid):
        e = db.session.get(Expense, eid) or abort(404)
        if request.method == "DELETE":
            db.session.delete(e)
        else:
            expense_fill(e, request.json or {})
        db.session.commit()
        return jsonify(ok=True)

    @app.route("/api/draw", methods=["POST"])
    @login_required("admin")
    def draw_new():
        d = request.json or {}
        amount = num(d.get("amount"))
        if not amount or amount <= 0:
            return jsonify(error="اكتب المبلغ"), 400
        w = Withdrawal(at=date_str(d.get("at")) or datetime.now(KSA).strftime("%Y-%m-%d"),
                       who="partners" if d.get("who") == "partners" else "me", amount=amount, note=text(d.get("note") or "", 200))
        db.session.add(w)
        db.session.commit()
        return jsonify(draw_json(w))

    @app.route("/api/draw/<int:wid>", methods=["DELETE"])
    @login_required("admin")
    def draw_del(wid):
        w = db.session.get(Withdrawal, wid) or abort(404)
        db.session.delete(w)
        db.session.commit()
        return jsonify(ok=True)

    # ---- tabby (admin)
    def tabby_fill(t, d):
        for f in ("cards", "link", "first"):
            if f in d:
                setattr(t, f, max(num(d[f]) or 0, 0))
        if "months" in d:
            try:
                t.months = min(max(int(d["months"]), 1), 36)
            except (TypeError, ValueError):
                pass
        if "note" in d:
            t.note = text(d["note"], 160)
        if "at" in d:
            t.at = date_str(d["at"]) or t.at
        if "received" in d:
            t.received = bool(d["received"])
        if d.get("provider") in ("tabby", "tamara"):
            t.provider = d["provider"]

    @app.route("/api/tabby", methods=["POST"])
    @login_required("admin")
    def tabby_new():
        d = request.json or {}
        t = TabbyOp(at=date_str(d.get("at")) or datetime.now(KSA).strftime("%Y-%m-%d"), months=4, received=False, provider="tabby")
        tabby_fill(t, d)
        if not (t.cards and t.link):
            return jsonify(error="اكتب قيمة البطاقات ومبلغ رابط الدفع"), 400
        if not t.first:
            t.first = round(t.link / (t.months or 4), 2)
        db.session.add(t)
        db.session.commit()
        return jsonify(tabby_json(t))

    @app.route("/api/tabby/<int:tid>", methods=["PUT", "DELETE"])
    @login_required("admin")
    def tabby_edit(tid):
        t = db.session.get(TabbyOp, tid) or abort(404)
        if request.method == "DELETE":
            db.session.delete(t)
        else:
            tabby_fill(t, request.json or {})
        db.session.commit()
        return jsonify(tabby_json(t))

    @app.route("/api/tabby/payout", methods=["POST"])
    @login_required("admin")
    def payout_new():
        d = request.json or {}
        at, amount = date_str(d.get("at")), num(d.get("amount"))
        if not at or not amount or amount <= 0:
            return jsonify(error="اكتب تاريخ العائد ومبلغه"), 400
        p = TabbyPayout.query.filter_by(at=at).first() or TabbyPayout(at=at)
        p.amount, p.note = amount, str(d.get("note") or "")[:200]
        db.session.add(p)
        for t in TabbyOp.query:
            if tabby_payday(t.at) == at:
                t.received = True
        db.session.commit()
        return jsonify(payout_json(p))

    @app.route("/api/tabby/payout/<int:pid>", methods=["DELETE"])
    @login_required("admin")
    def payout_del(pid):
        p = db.session.get(TabbyPayout, pid) or abort(404)
        for t in TabbyOp.query:
            if tabby_payday(t.at) == p.at:
                t.received = False
        db.session.delete(p)
        db.session.commit()
        return jsonify(ok=True)

    @app.route("/api/rate", methods=["PUT"])
    @login_required("admin")
    def rate_set():
        r = num((request.json or {}).get("rate"))
        if r is None or r > 1000:
            abort(400)
        s = db.session.get(Setting, "rate") or Setting(key="rate")
        s.value = str(r)
        db.session.merge(s)
        db.session.commit()
        return jsonify(rate=r)

    @app.route("/api/stock", methods=["PUT"])
    @login_required("admin")
    def stock_set():
        v = num((request.json or {}).get("stock"))
        if v is None or v < 0:
            abort(400)
        s = db.session.get(Setting, "stock") or Setting(key="stock")
        s.value = str(v)
        db.session.merge(s)
        db.session.commit()
        return jsonify(stock=v)

    @app.route("/api/share", methods=["PUT"])
    @login_required("admin")
    def share_set():
        v = num((request.json or {}).get("share"))
        if v is None or v > 100:
            abort(400)
        db.session.merge(Setting(key="share", value=str(v)))
        db.session.commit()
        return jsonify(share=v)

    @app.route("/api/rate/apply", methods=["POST"])
    @login_required("admin")
    def rate_apply():
        r = get_rate()
        n = 0
        q = Client.query.filter(Client.taken.isnot(None), Client.partner_id.is_(None), Client.paid.isnot(True))
        for c in q:
            d = due_of(c.taken, r)
            if c.due != d or c.rate != r:
                c.due, c.rate = d, r
                n += 1
        db.session.commit()
        return jsonify(changed=n, rate=r)

    # ---- import from the old ledger (admin)
    @app.route("/api/import", methods=["POST"])
    @login_required("admin")
    def import_data():
        try:
            d = json.loads(request.json.get("data") if request.is_json else request.get_data(as_text=True))
        except Exception:
            return jsonify(error="النص غير صالح"), 400
        made = 0
        slot = db.session.query(db.func.max(Client.slot)).filter(Client.partner_id.is_(None)).scalar() or 0
        for i, pd in enumerate(d.get("partners", []), 1):
            p = Partner(name=text(pd.get("name"), 120), capital=num(pd.get("capital")), order=pd.get("order") or i)
            db.session.add(p)
            db.session.flush()
            made += 1
        for cd in [x for pd in d.get("partners", []) for x in pd.get("clients", [])] + list(d.get("clients", [])):
                taken = num(cd.get("taken"))
                slot += 1
                db.session.add(Client(partner_id=None, slot=slot,
                                      name=text(cd.get("name"), 160), nid=text(cd.get("nid"), 40),
                                      phone=text(cd.get("phone"), 40), taken=taken,
                                      due=num(cd.get("due")), rate=num(cd.get("rate")),
                                      paid=bool(cd.get("paid"))))
        if d.get("rate") is not None:
            db.session.merge(Setting(key="rate", value=str(num(d["rate"]))))
        db.session.commit()
        return jsonify(partners=made)

    # ---- own password
    @app.route("/api/password", methods=["POST"])
    @login_required()
    def password():
        d = request.json or {}
        u = request.user
        if not u.check_password(d.get("old") or ""):
            return jsonify(error="كلمة المرور الحالية غير صحيحة"), 400
        new = d.get("new") or ""
        if len(new) < 6:
            return jsonify(error="كلمة المرور الجديدة 6 أحرف على الأقل"), 400
        u.set_password(new)
        db.session.commit()
        return jsonify(ok=True)

    @app.template_filter("num")
    def num_filter(v):
        v = round(float(v or 0), 2)
        return f"{v:,.0f}" if v == int(v) else f"{v:,.2f}"

    @app.after_request
    def headers(resp):
        resp.headers.setdefault("X-Frame-Options", "DENY")
        resp.headers.setdefault("Referrer-Policy", "same-origin")
        return resp


app = create_app()
