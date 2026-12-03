require('dotenv').config(); // <--- MUST BE LINE 1


const { createClient } = require('@supabase/supabase-js');

// Safely initialize Supabase (prevents server crash if keys are missing)
let supabase = null;
if (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) {
  supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
} else {
  console.warn("⚠️ WARNING: Supabase keys are missing in environment variables. File uploads will not work.");
}
const express = require('express');
const path = require('path');
const crypto = require('crypto');
const { rateLimit } = require('express-rate-limit');
const { Pool } = require('pg');
const institutionalAuthorization = require('./lib/institutional-authorization');
const session = require('express-session');
const flash = require('connect-flash');
const { Resend } = require('resend');
const multer = require('multer');
const bcrypt = require('bcryptjs');
const upload = multer({ 
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 } // Increased to 5MB for PDFs
});

// ============================================
// --- i18n: LANGUAGE DICTIONARIES ---
// ============================================
const langDicts = {
  en: require('./lang/en.json'),
  fr: require('./lang/fr.json'),
  sw: require('./lang/sw.json'),
  rn: require('./lang/rn.json')
};

const app = express();

app.set('trust proxy', 1);

const pool = new Pool({
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT || 5432),
  database: process.env.DB_NAME || 'postgres',
  ssl: process.env.DB_SSL === 'true'
    ? { rejectUnauthorized: false }
    : false,
  connectionTimeoutMillis: 10000
});
app.locals.pool = pool;
const resend = new Resend(process.env.RESEND_API_KEY || 're_missing_key');

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
// Serve static files (images, videos, CSS, JavaScript)
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.urlencoded({ extended: true }));
app.use(express.static('public'));

const sessionSecret = process.env.SESSION_SECRET;
if (!sessionSecret || Buffer.byteLength(sessionSecret) < 64) {
  throw new Error('SESSION_SECRET must be configured with at least 64 bytes.');
}

app.use(session({
  secret: sessionSecret,
  resave: false, 
  saveUninitialized: false,
  cookie: { secure: process.env.NODE_ENV === 'production' ? 'auto' : false, sameSite: 'lax', httpOnly: true }
}));

// ============================================
// --- i18n: MIDDLEWARE ---
// ============================================
app.use((req, res, next) => {
  const selected = (req.session && req.session.language) || 'en';
  res.locals.lang = langDicts[selected] || langDicts.en;
  res.locals.locale = langDicts[selected] ? selected : 'en';
  next();
});

app.use(flash());

app.use(async (req, res, next) => {
  res.locals.user = req.session.user || null;
  res.locals.flash = { success: req.flash('success'), error: req.flash('error') };
  res.locals.unseenDocs = 0;
  
  if (req.session.user && req.session.user.role === 'student') {
    try {
      const r = await pool.query(
        `SELECT COUNT(*) FROM document_requests WHERE student_id = $1 AND status != 'pending' AND seen_by_student = false`,
        [req.session.user.id]
      );
      res.locals.unseenDocs = parseInt(r.rows[0].count) || 0;
    } catch (e) { res.locals.unseenDocs = 0; }
  }

  res.locals.unreadNotifications = 0;
  if (req.session.user) {
    try {
      const notifRes = await pool.query(`
        SELECT
          (SELECT COUNT(*) FROM notifications WHERE user_id = $1 AND is_read = 0)
          +
          (SELECT COUNT(*) FROM messages WHERE receiver_id = $1 AND is_read = 0)
          AS count
      `, [req.session.user.id]);
      res.locals.unreadNotifications = parseInt(notifRes.rows[0].count, 10) || 0;
    } catch (e) { res.locals.unreadNotifications = 0; }
  }

  next();
});

function getGreeting() {
  const hour = new Date().getHours();
  if (hour < 12) return 'Good morning';
  if (hour < 18) return 'Good afternoon';
  return 'Good evening';
}




// ============================================
// --- PUBLIC APPLICATION FORM (/apply) ---
// ============================================
app.get('/apply', async (req, res) => {
  let programs = [];
  try {
    const r = await pool.query(`SELECT DISTINCT program FROM fee_structure WHERE program IS NOT NULL ORDER BY program`);
    programs = r.rows.map(x => x.program);
  } catch (e) { /* table may not exist in edge cases */ }

  if (!programs || programs.length === 0) {
    programs = ['Computer Engineering', 'Business Administration', 'Nursing', 'Civil Engineering', 'Law', 'Education'];
  }

  res.render('apply', { error: null, values: {}, programs });
});

app.post('/apply', async (req, res) => {
  const {
    full_name, email, phone, date_of_birth, gender, nationality, country_of_residence,
    high_school_name, high_school_gpa, english_test_type, english_test_score,
    intended_program, intended_semester, passport_number
  } = req.body;

  const values = req.body;
  const errors = [];

  if (!full_name || full_name.trim().length < 3) errors.push('Full name must be at least 3 characters.');
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errors.push('A valid email address is required.');
  if (!intended_program) errors.push('Please select an intended program.');
  if (!high_school_gpa || isNaN(Number(high_school_gpa)) || Number(high_school_gpa) < 0 || Number(high_school_gpa) > 4) {
    errors.push('High school GPA must be a number between 0 and 4.');
  }

  if (errors.length > 0) {
    let programs = [];
    try {
      const r = await pool.query(`SELECT DISTINCT program FROM fee_structure WHERE program IS NOT NULL ORDER BY program`);
      programs = r.rows.map(x => x.program);
    } catch (e) {}
    if (!programs || programs.length === 0) {
      programs = ['Computer Engineering', 'Business Administration', 'Nursing', 'Civil Engineering', 'Law', 'Education'];
    }
    return res.render('apply', { error: errors.join(' '), values, programs });
  }

  try {
    const result = await pool.query(`
      INSERT INTO applications
        (full_name, email, phone, date_of_birth, gender, nationality, country_of_residence,
         high_school_name, high_school_gpa, english_test_type, english_test_score,
         intended_program, intended_semester, passport_number, source, status)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'online','new')
      RETURNING id
    `, [
      full_name.trim(),
      email.trim().toLowerCase(),
      phone ? phone.trim() : null,
      date_of_birth || null,
      gender || null,
      nationality ? nationality.trim() : null,
      country_of_residence ? country_of_residence.trim() : null,
      high_school_name ? high_school_name.trim() : null,
      Number(high_school_gpa),
      english_test_type || null,
      english_test_score ? Number(english_test_score) : null,
      intended_program,
      Number(intended_semester) || 1,
      passport_number ? passport_number.trim().toUpperCase() : null
    ]);

    res.redirect(`/apply/success/${result.rows[0].id}`);
  } catch (err) {
    let programs = [];
    try {
      const r = await pool.query(`SELECT DISTINCT program FROM fee_structure WHERE program IS NOT NULL ORDER BY program`);
      programs = r.rows.map(x => x.program);
    } catch (e) {}
    if (!programs || programs.length === 0) {
      programs = ['Computer Engineering', 'Business Administration', 'Nursing', 'Civil Engineering', 'Law', 'Education'];
    }
    res.render('apply', { error: 'Submission error: ' + err.message, values, programs });
  }
});

app.get('/apply/success/:id', async (req, res) => {
  const appId = parseInt(req.params.id);
  if (!appId) return res.redirect('/apply');

  try {
    const result = await pool.query(
      `SELECT id, full_name, email, intended_program, created_at FROM applications WHERE id = $1`,
      [appId]
    );
    if (result.rows.length === 0) return res.redirect('/apply');
    res.render('apply-success', { application: result.rows[0] });
  } catch (err) {
    res.redirect('/apply');
  }
});


// ============================================
// --- AUTHENTICATION ---
// ============================================


// Server-generated, session-bound login CAPTCHA.
const createLoginCaptcha = () => {
  const characters = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let answer = '';
  for (let i = 0; i < 6; i++) {
    answer += characters[crypto.randomInt(0, characters.length)];
  }
  return { answer, question: answer };
};

const loginRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  handler: (req, res) => {
    return res.status(429).send(
      'Too many login attempts. Please wait 15 minutes before trying again.'
    );
  }
});

app.get('/login', (req, res) => {
  if (req.session.user) {
    return res.redirect('/sis/my');
  }

  const captcha = createLoginCaptcha();
  req.session.loginCaptchaAnswer = captcha.answer;

  res.render('login', {
    error: res.locals.flash.error,
    csrfToken: getSessionCsrfToken(req),
    captchaQuestion: captcha.question
  });
});

app.post('/login', loginRateLimiter, async (req, res) => {
  const { username, password, captchaAnswer, _csrf } = req.body;

  // Validate CSRF before processing credentials.
  if (!isValidSessionCsrfToken(req, _csrf)) {
    return res.status(403).send('Invalid or expired security token. Reload the login page.');
  }

  // CAPTCHA is generated and stored by the server, not trusted from the browser.
  const expectedCaptcha = req.session.loginCaptchaAnswer;
  delete req.session.loginCaptchaAnswer;

  const suppliedCaptcha = typeof captchaAnswer === 'string'
    ? captchaAnswer.trim().toUpperCase()
    : '';

  let captchaValid = false;
  if (
    typeof expectedCaptcha === 'string' &&
    /^[A-Z2-9]{6}$/.test(expectedCaptcha) &&
    /^[A-Z2-9]{6}$/.test(suppliedCaptcha)
  ) {
    captchaValid = crypto.timingSafeEqual(
      Buffer.from(expectedCaptcha, 'utf8'),
      Buffer.from(suppliedCaptcha, 'utf8')
    );
  }

  if (!captchaValid) {
    req.flash('error', 'Security verification failed. Please try again.');
    return res.redirect('/login');
  }

  try {
    if (typeof username !== 'string' || typeof password !== 'string' ||
        !username.trim() || !password) {
      req.flash('error', 'Invalid credentials');
      return res.redirect('/login');
    }

    const result = await pool.query(`
      SELECT u.*
      FROM users u
      LEFT JOIN student_profiles sp ON sp.user_id = u.id
      WHERE (u.username = $1 OR sp.admission_number = $1)
      LIMIT 1
    `, [username.trim()]);

    if (result.rows.length === 0) {
      req.flash('error', 'Invalid credentials');
      return res.redirect('/login');
    }

    const user = result.rows[0];

    const passwordMatches = await bcrypt.compare(
      password,
      user.password || ''
    );

    if (!passwordMatches) {
      req.flash('error', 'Invalid credentials');
      return res.redirect('/login');
    }

    // Never allow an inactive or not-yet-activated account into a portal.
    if (Number(user.is_active) !== 1) {
      req.flash('error', 'This account is not active. Complete account activation or contact the Registrar.');
      return res.redirect('/login');
    }

    if (user.must_change_password === true) {
      req.flash('error', 'Your account requires a password update before portal access. Contact the Registrar.');
      return res.redirect('/login');
    }

    // Preserve the existing Dean faculty lookup.
    let deanFaculty = null;

    try {
      const deanCheck = await pool.query(
        `SELECT id, name, code
         FROM faculties
         WHERE dean_id = $1
         LIMIT 1`,
        [user.id]
      );

      if (deanCheck.rows.length > 0) {
        deanFaculty = deanCheck.rows[0];
      }
    } catch (e) {
      console.log('Dean faculty check skipped:', e.message);
    }

    if (deanFaculty) {
      user.dean_faculty = deanFaculty;
    }

    // Regenerate the session ID to prevent session fixation.
    req.session.regenerate((sessionError) => {
      if (sessionError) {
        console.error('SIS SESSION REGENERATION ERROR:', sessionError);
        return res.status(500).send('Login error. Please try again.');
      }

      req.session.user = user;

      req.session.save((saveError) => {
        if (saveError) {
          console.error('SIS SESSION SAVE ERROR:', saveError);
          return res.status(500).send('Login error. Please try again.');
        }

        if (user.role === 'intl_officer')
          return res.redirect('/sis/intl');

        if (user.role === 'finance_staff')
          return res.redirect('/sis/finance');

        if (user.role === 'it_staff')
          return res.redirect('/sis/it');

        if (user.role === 'admin')
          return res.redirect('/sis/admin');

        if (user.role === 'dean' || deanFaculty)
          return res.redirect('/sis/dean');

        if (user.role === 'department_head')
          return res.redirect('/sis/department-head');

        if (user.role === 'advisor')
          return res.redirect('/sis/advisor');

        if (user.role === 'rectorate')
          return res.redirect('/sis/rectorate-portal');
        if (user.role === 'director')
          return res.redirect('/sis/directorate-portal');

        if (user.role === 'teacher')
          return res.redirect('/sis/faculty');

        return res.redirect('/sis/my');
      });
    });

  } catch (err) {
    console.error('SIS LOGIN ERROR:', err);
    res.status(500).send('Login error. Please try again.');
  }
});

app.get('/logout', (req, res) => {
  req.session.destroy();
  res.redirect('/login');
});
const requireLogin = (req, res, next) => {
  if (!req.session.user) return res.redirect('/login');
  next();
};

// ============================================
 // --- SESSION-BOUND CSRF PROTECTION ---
 // ============================================
const getSessionCsrfToken = (req) => {
  if (!req.session.csrfToken) {
    req.session.csrfToken = crypto.randomBytes(32).toString('hex');
  }
  return req.session.csrfToken;
};

const isValidSessionCsrfToken = (req, suppliedToken) => {
  const expectedToken = req.session && req.session.csrfToken;
  if (typeof expectedToken !== 'string' ||
      typeof suppliedToken !== 'string' ||
      !/^[a-f0-9]{64}$/.test(expectedToken) ||
      !/^[a-f0-9]{64}$/.test(suppliedToken)) {
    return false;
  }
  const expected = Buffer.from(expectedToken, 'hex');
  const supplied = Buffer.from(suppliedToken, 'hex');
  return expected.length === supplied.length &&
    crypto.timingSafeEqual(expected, supplied);
};

// ============================================
// --- CENTRALIZED SECURITY MIDDLEWARE ---
// ============================================
const requireRole = (...allowedRoles) => {
  return (req, res, next) => {
    if (!req.session.user) {
      return res.redirect('/login');
    }
    
    if (!allowedRoles.includes(req.session.user.role)) {
      return res.status(403).send(`
        <div style="font-family: system-ui; padding: 3rem; text-align: center; max-width: 600px; margin: 0 auto;">
          <div style="font-size: 4rem; margin-bottom: 1rem;">🔒</div>
          <h1 style="color: #b33e2e; font-size: 2rem; margin-bottom: 1rem;">Access Denied</h1>
          <p style="color: #64748b; font-size: 1rem; line-height: 1.6; margin-bottom: 2rem;">
            You do not have permission to access this page.<br>
            Your role: <strong>${req.session.user.role}</strong><br>
            Required role(s): <strong>${allowedRoles.join(', ')}</strong>
          </p>
          <a href="/sis/my" style="display: inline-block; padding: 0.75rem 1.5rem; background: #0a1e32; color: white; text-decoration: none; border-radius: 8px; font-weight: 700;">
            ← Return to My Portal
          </a>
        </div>
      `);
    }
    
    next();
  };
};



// ============================================
// --- INTERNATIONAL OFFICE: TEAM GUARD ---
// ============================================
const requireIntlTeam = (allowedTeams) => {
  return (req, res, next) => {
    if (!req.session.user) return res.redirect('/login');

    const { intl_role, intl_team } = req.session.user;

    // System Admin + Overall Director (All Teams) bypass all team checks
    if (req.session.user.role === 'admin' || intl_team === 'All Teams') {
      return next();
    }

    // Team members must belong to one of the allowed teams
    if (allowedTeams.includes(intl_team)) {
      return next();
    }

    // Block — never trust the frontend
    return res.status(403).send(`
      <html><body style="font-family:system-ui;padding:4rem;text-align:center;background:#f4f6fa;">
        <div style="max-width:520px;margin:0 auto;background:#fff;padding:2.5rem;border-radius:16px;box-shadow:0 8px 28px rgba(24,39,75,.055);">
          <div style="width:60px;height:60px;background:#fdf2f4;border-radius:50%;display:grid;place-items:center;margin:0 auto 1rem;font-size:1.6rem;">🔒</div>
          <h1 style="color:#b33e2e;margin:0 0 1rem;">Access Denied</h1>
          <p style="color:#718096;line-height:1.6;">This tool belongs to the <strong>${allowedTeams.join(' or ')}</strong>.</p>
          <p style="color:#718096;">Your team: <strong>${intl_team || 'Unassigned'}</strong></p>
          <a href="/sis/intl" style="display:inline-block;margin-top:1rem;padding:12px 24px;background:#111d35;color:#fff;text-decoration:none;border-radius:10px;font-weight:700;">← Back to Intl Office</a>
        </div>
      </body></html>
    `);
  };
};


// ============================================
// ============================================
// --- NOTIFICATIONS API ---
// Includes ordinary notifications and unread incoming messages.
// ============================================
app.get('/api/notifications', requireLogin, async (req, res) => {
  try {
    const userId = req.session.user.id;
    const messageLink = req.session.user.role === 'student'
      ? '/sis/my/messages'
      : '/sis/faculty/messages';

    const [notifResult, messageResult, countResult] = await Promise.all([
      pool.query(`
        SELECT id, title, body, link, is_read, created_at
        FROM notifications
        WHERE user_id = $1
        ORDER BY created_at DESC
        LIMIT 10
      `, [userId]),

      pool.query(`
        SELECT
          m.id,
          u.full_name AS sender_name,
          m.subject,
          m.body,
          m.created_at
        FROM messages m
        JOIN users u ON u.id = m.sender_id
        WHERE m.receiver_id = $1
          AND m.is_read = 0
        ORDER BY m.created_at DESC, m.id DESC
        LIMIT 10
      `, [userId]),

      pool.query(`
        SELECT
          (SELECT COUNT(*) FROM notifications WHERE user_id = $1 AND is_read = 0)
          +
          (SELECT COUNT(*) FROM messages WHERE receiver_id = $1 AND is_read = 0)
          AS count
      `, [userId])
    ]);

    const messageNotifications = messageResult.rows.map(m => ({
      id: `message-${m.id}`,
      title: `New message from ${m.sender_name || 'User'}`,
      body: `${m.subject ? m.subject + ': ' : ''}${m.body || ''}`.slice(0, 180),
      link: messageLink,
      is_read: 0,
      created_at: m.created_at,
      type: 'message'
    }));

    const notifications = [...notifResult.rows, ...messageNotifications]
      .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
      .slice(0, 10);

    res.json({
      notifications,
      unreadCount: Number(countResult.rows[0].count) || 0
    });
  } catch (err) {
    console.error('Notifications API error:', err);
    res.status(500).json({ error: 'Unable to load notifications' });
  }
});

app.post('/api/notifications/:id/read', requireLogin, async (req, res) => {
  try {
    const userId = req.session.user.id;
    const notificationId = String(req.params.id);

    if (notificationId.startsWith('message-')) {
      const messageId = Number(notificationId.slice(8));

      if (!Number.isSafeInteger(messageId) || messageId <= 0) {
        return res.status(400).json({ error: 'Invalid message notification ID' });
      }

      await pool.query(`
        UPDATE messages
        SET is_read = 1
        WHERE id = $1 AND receiver_id = $2
      `, [messageId, userId]);
    } else {
      const numericId = Number(notificationId);

      if (!Number.isSafeInteger(numericId) || numericId <= 0) {
        return res.status(400).json({ error: 'Invalid notification ID' });
      }

      await pool.query(`
        UPDATE notifications
        SET is_read = 1
        WHERE id = $1 AND user_id = $2
      `, [numericId, userId]);
    }

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Unable to mark notification as read' });
  }
});

app.post('/api/notifications/read-all', requireLogin, async (req, res) => {
  try {
    const userId = req.session.user.id;

    await Promise.all([
      pool.query(
        'UPDATE notifications SET is_read = 1 WHERE user_id = $1',
        [userId]
      ),
      pool.query(
        'UPDATE messages SET is_read = 1 WHERE receiver_id = $1',
        [userId]
      )
    ]);

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Unable to mark all notifications as read' });
  }
});

app.get('/', (req, res) => res.redirect('/login'));

// ============================================
// --- i18n: LANGUAGE SWITCHER ROUTE ---
// ============================================
app.get('/set-language/:locale', (req, res) => {
  const { locale } = req.params;
  if (langDicts[locale]) {
    req.session.language = locale;
  }
  res.redirect(req.get('referer') || '/sis/my');
});

// ============================================
// --- STUDENT DASHBOARD & ACADEMICS ---
// ============================================
app.get('/sis/my', requireRole('student'), async (req, res) => {
  try {
    const profileRes = await pool.query(`SELECT * FROM student_profiles WHERE user_id = $1`, [req.session.user.id]);
    const profile = profileRes.rows[0] || { current_semester: 1, class_level: 'Computer Engineering' };
    
    const creditsRes = await pool.query(`
      SELECT COALESCE(SUM(c.credits), 0) as total_credits 
      FROM enrollments e 
      JOIN courses c ON c.id = e.course_id 
      WHERE e.user_id = $1
    `, [req.session.user.id]);
    const credits = creditsRes.rows[0].total_credits;

        // ==============================
    // REAL DASHBOARD CALCULATIONS
    // ==============================
    
    // 1. Calculate real CGPA from published grades
    const cgpaRes = await pool.query(`
      SELECT 
        COALESCE(ROUND(SUM(g.gpa_points * c.credits) / NULLIF(SUM(c.credits), 0), 2), 0.00) as cgpa
      FROM grades g
      JOIN course_sections s ON s.id = g.section_id
      JOIN courses c ON c.id = s.course_id
      WHERE g.student_id = $1 AND g.is_published = true
    `, [req.session.user.id]);
    const realGpa = Number(cgpaRes.rows[0].cgpa).toFixed(2);

    // 2. Calculate real debt (tuition - payments) with scholarship applied
    const feeRes = await pool.query(`
      SELECT COALESCE(fs.amount, 0) as amount
      FROM fee_structure fs
      WHERE LOWER(fs.program) = LOWER($1) AND fs.semester = $2
      LIMIT 1
    `, [profile.class_level, profile.current_semester]);
    const baseTuition = Number(feeRes.rows[0]?.amount) || 0;
    
    // Apply scholarship (same logic as finance page)
    const studentScholarshipRes = await pool.query(`
      SELECT is_international, high_school_gpa FROM student_profiles WHERE user_id = $1
    `, [req.session.user.id]);
    const sp = studentScholarshipRes.rows[0] || {};
    let scholarshipPct = 0;
    if (sp.is_international) scholarshipPct = 50;
    if (sp.high_school_gpa >= 3.0 && sp.high_school_gpa < 3.5) scholarshipPct = 75;
    if (sp.high_school_gpa >= 3.5 && sp.high_school_gpa < 3.8) scholarshipPct = 90;
    if (sp.high_school_gpa >= 3.8) scholarshipPct = 100;
    
    const netTuition = baseTuition - (baseTuition * scholarshipPct / 100);
    
    const paidRes = await pool.query(`SELECT COALESCE(SUM(amount), 0) as total FROM payments WHERE student_id = $1`, [req.session.user.id]);
    const totalPaidDash = Number(paidRes.rows[0].total);
    const realBalance = Math.max(0, netTuition - totalPaidDash);

    // 3. Get the NEXT upcoming installment payment
    const nextInstRes = await pool.query(`
      SELECT amount, due_date, status FROM installment_schedules 
      WHERE student_id = $1 AND status IN ('unpaid', 'overdue')
      ORDER BY due_date ASC LIMIT 1
    `, [req.session.user.id]);
    const nextInstallment = nextInstRes.rows[0] || null;
    
    // 4. Count overdue installments
    const overdueCountRes = await pool.query(`
      SELECT COUNT(*) as count, COALESCE(SUM(amount), 0) as total
      FROM installment_schedules 
      WHERE student_id = $1 AND status = 'overdue'
    `, [req.session.user.id]);
    const overdueCount = parseInt(overdueCountRes.rows[0].count) || 0;
    const overdueTotal = Number(overdueCountRes.rows[0].total) || 0;

    // 5. Build stats object with REAL values
    const stats = { 
      gpa: realGpa, 
      credits: credits, 
      balance: realBalance, 
      semester: profile.current_semester,
      nextInstallment: nextInstallment,
      overdueCount: overdueCount,
      overdueTotal: overdueTotal
    };

       // ✅ Fix: only count announcements NEWER than last view
    const newAnnCount = await pool.query(`
      SELECT COUNT(*) FROM course_announcements a
      JOIN course_sections s ON s.id = a.section_id
      JOIN enrollments e ON e.section_id = s.id
      WHERE e.user_id = $1 
      AND a.created_at > COALESCE(
        (SELECT last_announcements_view_at FROM users WHERE id = $1),
        NOW() - INTERVAL '7 days'
      )
    `, [req.session.user.id]);
    
    const globalAnnCount = await pool.query(`
      SELECT COUNT(*) FROM global_announcements 
      WHERE created_at > COALESCE(
        (SELECT last_announcements_view_at FROM users WHERE id = $1),
        NOW() - INTERVAL '7 days'
      )
    `, [req.session.user.id]);

    const targetedRes = await pool.query(`
      SELECT * FROM targeted_announcements 
      WHERE target_role IN ('student', 'all') 
      ORDER BY created_at DESC LIMIT 5
    `);

    res.render('dashboard', { 
      user: req.session.user, 
      profile: profile, 
      stats: stats, 
      greeting: getGreeting(),
      announcementCount: parseInt(newAnnCount.rows[0].count) || 0,
      globalAnnouncementCount: parseInt(globalAnnCount.rows[0].count) || 0,
      targetedMessages: targetedRes.rows
    });
  } catch (err) {
    res.status(500).send("Dashboard Error: " + err.message);
  }
});

// ============================================
// --- STUDENT: TIMETABLE ---
// ============================================
app.get('/sis/my/timetable', requireRole('student'), async (req, res) => {
  try {
  const scheduleRes = await pool.query(`
  SELECT
    c.code, c.title, c.credits,
    COALESCE(s.group_name, 'TBA') AS group_name,
    s.day_of_week,
    s.start_time,
    s.end_time,
    COALESCE(s.room, 'TBA') AS room,
    u.full_name AS teacher_name,
    s.id AS section_id
  FROM enrollments e
  JOIN courses c ON c.id = e.course_id
  LEFT JOIN course_sections s ON s.id = e.section_id
  LEFT JOIN users u ON u.id = s.teacher_id
  WHERE e.user_id = $1
    AND COALESCE(e.status, '') <> 'withdrawn'
  ORDER BY c.code ASC
`, [req.session.user.id]);

    const profileRes = await pool.query(`
      SELECT sp.class_level, sp.current_semester, sp.admission_number 
      FROM student_profiles sp WHERE sp.user_id = $1
    `, [req.session.user.id]);

    const allClasses = scheduleRes.rows;
    const profile = profileRes.rows[0] || {};

    const classes = allClasses.filter(c => c.day_of_week && c.start_time);
    const missingSchedule = allClasses.filter(c => !c.day_of_week || !c.start_time);

    const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    const timeSlots = ['08:00','09:00','10:00','11:00','12:00','13:00','14:00','15:00','16:00','17:00','18:00','19:00'];

    const colorPalette = ['#1e88e5','#43a047','#e53935','#8e24aa','#fb8c00','#00acc1','#3949ab','#d81b60'];
    const colorMap = {};
    let colorIndex = 0;
    classes.forEach(cls => {
      if (!colorMap[cls.code]) {
        colorMap[cls.code] = colorPalette[colorIndex % colorPalette.length];
        colorIndex++;
      }
    });

    const grid = {};
    days.forEach(day => {
      grid[day] = {};
      timeSlots.forEach(time => grid[day][time] = null);
    });

    classes.forEach(cls => {
      const start = cls.start_time.slice(0, 5);
      const end = cls.end_time ? cls.end_time.slice(0, 5) : '';
      if (grid[cls.day_of_week] && grid[cls.day_of_week][start] !== undefined) {
        grid[cls.day_of_week][start] = {
          ...cls,
          start_time: start,
          end_time: end,
          color: colorMap[cls.code]
        };
      }
    });

    const totalCredits = classes.reduce((sum, c) => sum + Number(c.credits), 0);

    res.render('timetable', {
      user: req.session.user,
      profile,
      totalCredits,
      grid,
      days,
      timeSlots,
      courses: classes,
      missingSchedule
    });
  } catch (err) {
    res.status(500).send("Timetable Error: " + err.message);
  }
});
app.get('/sis/my/attendance', requireRole('student'), async (req, res) => {
  try {
 const attendanceRes = await pool.query(`
  SELECT c.code, c.title,
         COUNT(a.id) as total_classes,
         COUNT(CASE WHEN a.status = 'Present' THEN 1 END) as attended_classes
  FROM enrollments e
  JOIN courses c ON c.id = e.course_id
  LEFT JOIN course_sections s ON s.id = e.section_id
  LEFT JOIN attendance a ON a.section_id = s.id AND a.student_id = e.user_id
  WHERE e.user_id = $1
    AND COALESCE(e.status, '') <> 'withdrawn'
  GROUP BY c.id, c.code, c.title
`, [req.session.user.id]);

    const attendanceData = attendanceRes.rows.map(row => {
      const total = Number(row.total_classes);
      const attended = Number(row.attended_classes);
      const percentage = total > 0 ? Math.round((attended / total) * 100) : 0;
      return { ...row, percentage, isBlocked: percentage < 70 && total > 0 };
    });

    res.render('attendance', { user: req.session.user, attendanceData: attendanceData });
  } catch (err) { res.status(500).send("Attendance Error: " + err.message); }
});

// ============================================
// --- STUDENT: CGPA SIMULATOR ---
// ============================================
app.get('/sis/my/cgpa-simulator', requireRole('student'), async (req, res) => {
  try {
    const pastGradesRes = await pool.query(`
      SELECT c.credits, g.gpa_points 
      FROM grades g
      JOIN course_sections s ON s.id = g.section_id
      JOIN courses c ON c.id = s.course_id
      WHERE g.student_id = $1 AND g.is_published = true
    `, [req.session.user.id]);

    let currentCredits = 0;
    let currentPoints = 0;
    pastGradesRes.rows.forEach(row => {
      currentCredits += Number(row.credits);
      currentPoints += (Number(row.gpa_points) * Number(row.credits));
    });
    const currentCGPA = currentCredits > 0 ? (currentPoints / currentCredits).toFixed(2) : '0.00';

    const activeCoursesRes = await pool.query(`
      SELECT c.id, c.code, c.title, c.credits 
      FROM enrollments e
      JOIN courses c ON c.id = e.course_id
      WHERE e.user_id = $1
      ORDER BY c.code ASC
    `, [req.session.user.id]);

    res.render('student-cgpa-simulator', {
      user: req.session.user,
      currentCGPA,
      currentCredits,
      currentPoints,
      activeCourses: activeCoursesRes.rows
    });
  } catch (err) { res.status(500).send("CGPA Simulator Error: " + err.message); }
});


app.get('/sis/my/transcript', requireRole('student'), async (req, res) => {
  try {
    const gradesRes = await pool.query(`
      WITH processed_withdrawals AS (
        SELECT DISTINCT ON (w.section_id)
          w.section_id,
          w.course_id
        FROM course_withdrawals w
        WHERE w.student_id = $1
          AND w.status = 'processed'
          AND w.section_id IS NOT NULL
        ORDER BY w.section_id, w.processed_at DESC
      )

      SELECT
        c.code,
        c.title,
        c.credits,
        g.midterm_grade,
        g.final_grade,
        g.letter_grade,
        g.gpa_points,
        c.semester_number
      FROM grades g
      JOIN course_sections s ON s.id = g.section_id
      JOIN courses c ON c.id = s.course_id
      WHERE g.student_id = $1
        AND g.is_published = true
        AND NOT EXISTS (
          SELECT 1
          FROM processed_withdrawals pw
          WHERE pw.section_id = g.section_id
        )

      UNION ALL

      SELECT
        c.code,
        c.title,
        c.credits,
        NULL AS midterm_grade,
        NULL AS final_grade,
        'W' AS letter_grade,
        0 AS gpa_points,
        c.semester_number
      FROM processed_withdrawals pw
      JOIN courses c ON c.id = pw.course_id

      ORDER BY semester_number ASC, title ASC
    `, [req.session.user.id]);

    const courses = gradesRes.rows;

    let totalCredits = 0;
    let totalPoints = 0;

    courses.forEach(course => {
      // Withdrawn courses remain visible but do not affect CGPA.
      if (course.letter_grade === 'W') return;

      totalCredits += Number(course.credits) || 0;
      totalPoints +=
        (Number(course.gpa_points) || 0) *
        (Number(course.credits) || 0);
    });

    const cgpa = totalCredits > 0
      ? (totalPoints / totalCredits).toFixed(2)
      : '0.00';

    res.render('transcript', {
      user: req.session.user,
      courses,
      totalCredits,
      cgpa
    });

  } catch (err) {
    console.error('Transcript loading error:', err);
    res.status(500).send('Unable to load transcript.');
  }
});


app.get('/sis/my/registration', requireRole('student'), async (req, res) => {
  try {
    const feeRes = await pool.query(`
      SELECT COALESCE(fs.amount, 0) AS amount_billed,
             COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.student_id = $1), 0) AS amount_paid
      FROM student_profiles sp
      LEFT JOIN fee_structure fs ON LOWER(fs.program) = LOWER(sp.class_level) AND fs.semester = sp.current_semester
      WHERE sp.user_id = $1
    `, [req.session.user.id]);

    if (feeRes.rows.length > 0) {
      const debt = Number(feeRes.rows[0].amount_billed) - Number(feeRes.rows[0].amount_paid);
      
      const instRes2 = await pool.query(`SELECT id FROM installment_requests WHERE student_id = $1 AND status = 'approved'`, [req.session.user.id]);
      const hasApprovedInstallment2 = instRes2.rows.length > 0;

      if (debt > 0 && !hasApprovedInstallment2) {
        req.flash('error', `Financial Hold: You owe $${debt.toFixed(2)}. You must clear your balance or have an approved installment plan to register.`);
        return res.redirect('/sis/my/finance');
      }
    }

    const enrollCheck = await pool.query(`SELECT id FROM enrollments WHERE user_id = $1 LIMIT 1`, [req.session.user.id]);
    const hasRegistered = enrollCheck.rows.length > 0;

      // ============================================
    // ✅ NEW: Guided Registration — Get student's semester and settings
    // ============================================
    const semesterRes = await pool.query(`
      SELECT current_semester FROM student_profiles WHERE user_id = $1
    `, [req.session.user.id]);
    const studentSemester = semesterRes.rows[0]?.current_semester || 1;

    const settingsRes = await pool.query(`SELECT * FROM registration_settings LIMIT 1`);
    const settings = settingsRes.rows[0] || { min_credits: 12, max_credits: 21, registration_open: true };

    // Check if registration is globally closed
    if (!settings.registration_open) {
      req.flash('error', 'Registration is currently closed. Please check back during the registration window.');
      return res.redirect('/sis/my');
    }

    // Get list of courses student has FAILED (for retake eligibility)
    const failedRes = await pool.query(`
      SELECT DISTINCT c.id FROM grades g
      JOIN course_sections s ON s.id = g.section_id
      JOIN courses c ON c.id = s.course_id
      WHERE g.student_id = $1 AND g.letter_grade = 'F' AND g.is_published = true
    `, [req.session.user.id]);
    const failedCourseIds = failedRes.rows.map(r => r.id);

    // ✅ CHANGED: Show ALL courses (no semester filter). Quota 0 no longer blocks.
     // ============================================
// ✅ Filter courses to the student's OWN department only
// ============================================
const coursesRes = await pool.query(`
  SELECT c.*, COALESCE(NULLIF(c.quota, 0), 40) as quota,
         s.id as section_id, s.day_of_week, s.start_time, s.end_time,
         ((SELECT COUNT(*) FROM enrollments e WHERE e.course_id = c.id) + 
          (SELECT COUNT(*) FROM course_registrations cr WHERE cr.course_id = c.id AND cr.status = 'pending_advisor')) as enrolled_count,
         CASE WHEN c.semester_number > $1 THEN true ELSE false END AS is_future
  FROM courses c 
  LEFT JOIN course_sections s ON s.course_id = c.id
  JOIN student_profiles sp ON sp.user_id = $2
  JOIN departments d ON d.id = c.department_id
  WHERE 
    -- Match student's class_level against department name, ignoring case + "Department of" prefix
    LOWER(d.name) = LOWER('Department of ' || sp.class_level)
    OR LOWER(d.name) = LOWER(sp.class_level)
    OR LOWER(REPLACE(d.name, 'Department of ', '')) = LOWER(sp.class_level)
  ORDER BY c.semester_number ASC, c.code ASC
`, [studentSemester, req.session.user.id]);

    const passedRes = await pool.query(`
      SELECT c.id FROM grades g 
      JOIN course_sections s ON s.id = g.section_id 
      JOIN courses c ON c.id = s.course_id 
      WHERE g.student_id = $1 AND g.letter_grade NOT IN ('F', 'N/A') AND g.is_published = true
    `, [req.session.user.id]);
    const passedCourseIds = passedRes.rows.map(r => r.id);

    const enrolledRes = await pool.query(`
      SELECT c.id, s.day_of_week, s.start_time, s.end_time 
      FROM enrollments e JOIN courses c ON c.id = e.course_id LEFT JOIN course_sections s ON s.id = e.section_id WHERE e.user_id = $1
      UNION
      SELECT c.id, s.day_of_week, s.start_time, s.end_time 
      FROM course_registrations cr JOIN courses c ON c.id = cr.course_id LEFT JOIN course_sections s ON s.course_id = c.id WHERE cr.student_id = $1 AND cr.status IN ('draft', 'pending_advisor')
    `, [req.session.user.id]);

    const cartRes = await pool.query(`SELECT cr.id as cart_id, cr.course_id, c.title, c.code, c.credits FROM course_registrations cr JOIN courses c ON c.id = cr.course_id WHERE cr.student_id = $1 AND cr.status = 'draft'`, [req.session.user.id]);
    const pendingRes = await pool.query(`SELECT cr.id as cart_id, cr.course_id, c.title, c.code, c.credits FROM course_registrations cr JOIN courses c ON c.id = cr.course_id WHERE cr.student_id = $1 AND cr.status = 'pending_advisor'`, [req.session.user.id]);

    // ✅ CHANGED: isEligible is ALWAYS true. `reason` is informational only.
    // Server-side guards still exist on POST /add for prereq, conflict, credits.
    const processedCourses = coursesRes.rows.map(course => {
      let reason = '';

      if (course.is_future) {
        reason = 'Future Semester';
      }

      if (course.enrolled_count >= course.quota) {
        reason = 'Section Full';
      }

      if (course.prerequisite_id && !passedCourseIds.includes(course.prerequisite_id)) {
        reason = 'Missing Prerequisite';
      }

      if (course.day_of_week && course.start_time) {
        const conflict = enrolledRes.rows.find(e => 
          e.id !== course.id && 
          e.day_of_week === course.day_of_week && 
          e.start_time === course.start_time
        );
        if (conflict) {
          reason = 'Schedule Conflict';
        }
      }

      return { ...course, isEligible: true, reason };
    });

      const totalCartCredits = cartRes.rows.reduce((sum, c) => sum + Number(c.credits), 0);
    const totalPendingCredits = pendingRes.rows.reduce((sum, c) => sum + Number(c.credits), 0);
    
    res.render('registration', { 
      user: req.session.user, 
      courses: processedCourses, 
      cart: cartRes.rows, 
      pending: pendingRes.rows, 
      hasRegistered,
      studentSemester,
      minCredits: settings.min_credits,
      maxCredits: settings.max_credits,
      registrationOpen: settings.registration_open,
      totalCartCredits,
      totalPendingCredits
    });
  } catch (err) {
    res.status(500).send("Registration Error: " + err.message);
  }
});

app.post('/sis/my/registration/add', requireRole('student'), async (req, res) => {
  const courseId = Number(req.body.course_id);

  try {
    const feeRes = await pool.query(`
      SELECT COALESCE(fs.amount, 0) AS amount_billed,
             COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.student_id = $1), 0) AS amount_paid
      FROM student_profiles sp
      LEFT JOIN fee_structure fs ON LOWER(fs.program) = LOWER(sp.class_level) AND fs.semester = sp.current_semester
      WHERE sp.user_id = $1
    `, [req.session.user.id]);

    if (feeRes.rows.length > 0) {
      const debt = Number(feeRes.rows[0].amount_billed) - Number(feeRes.rows[0].amount_paid);
      const instRes2 = await pool.query(`SELECT id FROM installment_requests WHERE student_id = $1 AND status = 'approved'`, [req.session.user.id]);
      const hasApprovedInstallment2 = instRes2.rows.length > 0;

      if (debt > 0 && !hasApprovedInstallment2) {
        req.flash('error', `Financial Hold: You owe $${debt.toFixed(2)}. You must clear your balance or have an approved installment plan to register.`);
        return res.redirect('/sis/my/registration');
      }
    }

    const courseRes = await pool.query(`
      SELECT c.*, COALESCE(NULLIF(c.quota, 0), 40) as quota, s.day_of_week, s.start_time, s.end_time,
             (SELECT COUNT(*) FROM enrollments e WHERE e.course_id = c.id) + 
             (SELECT COUNT(*) FROM course_registrations cr WHERE cr.course_id = c.id AND cr.status = 'pending_advisor') as enrolled_count
      FROM courses c LEFT JOIN course_sections s ON s.course_id = c.id WHERE c.id = $1 LIMIT 1
    `, [courseId]);
    
    if (courseRes.rows.length === 0) return res.redirect('/sis/my/registration');
    const course = courseRes.rows[0];

    if (course.enrolled_count >= course.quota) {
      const onWaitlist = await pool.query(`SELECT id FROM course_registrations WHERE student_id = $1 AND course_id = $2 AND status = 'waitlisted'`, [req.session.user.id, courseId]);
      
      if (onWaitlist.rows.length > 0) {
        req.flash('error', 'You are already on the waitlist for this course.');
        return res.redirect('/sis/my/registration');
      }

      await pool.query(`INSERT INTO course_registrations (student_id, course_id, status) VALUES ($1, $2, 'waitlisted')`, [req.session.user.id, courseId]);
      
      const waitPos = await pool.query(`SELECT COUNT(*) FROM course_registrations WHERE course_id = $1 AND status = 'waitlisted'`, [courseId]);
      
      req.flash('success', `Section is full. You have been added to the waitlist. Your position: #${waitPos.rows[0].count}`);
      return res.redirect('/sis/my/registration');
    }

    if (course.prerequisite_id) {
      const passedCheck = await pool.query(`
        SELECT g.id FROM grades g JOIN course_sections s ON s.id = g.section_id
        WHERE g.student_id = $1 AND s.course_id = $2 AND g.letter_grade NOT IN ('F', 'N/A') AND g.is_published = true
      `, [req.session.user.id, course.prerequisite_id]);
      
      if (passedCheck.rows.length === 0) {
        req.flash('error', 'Cannot add course: Missing prerequisite.');
        return res.redirect('/sis/my/registration');
      }
    }

    if (course.day_of_week && course.start_time) {
      const conflictCheck = await pool.query(`
        SELECT e.id FROM enrollments e JOIN course_sections s ON s.id = e.section_id
        WHERE e.user_id = $1 AND s.day_of_week = $2 AND s.start_time = $3
        UNION
        SELECT cr.id FROM course_registrations cr JOIN courses c ON c.id = cr.course_id LEFT JOIN course_sections s ON s.course_id = c.id
        WHERE cr.student_id = $1 AND cr.status IN ('draft', 'pending_advisor') AND s.day_of_week = $2 AND s.start_time = $3
      `, [req.session.user.id, course.day_of_week, course.start_time]);

      if (conflictCheck.rows.length > 0) {
        req.flash('error', 'Cannot add course: Schedule conflict with another course.');
        return res.redirect('/sis/my/registration');
      }
    }





    // ✅ NEW: Enforce max credit limit
    const settingsRes = await pool.query(`SELECT * FROM registration_settings LIMIT 1`);
    const settings = settingsRes.rows[0] || { min_credits: 12, max_credits: 21 };
    
    const currentCartRes = await pool.query(`
      SELECT COALESCE(SUM(c.credits), 0) as total_credits
      FROM course_registrations cr
      JOIN courses c ON c.id = cr.course_id
      WHERE cr.student_id = $1 AND cr.status IN ('draft', 'pending_advisor')
    `, [req.session.user.id]);
    const currentCredits = Number(currentCartRes.rows[0].total_credits);
    const newCourseCredits = Number(course.credits);
    
    if (currentCredits + newCourseCredits > settings.max_credits) {
      req.flash('error', `Cannot add "${course.code}": Credit limit exceeded. You have ${currentCredits}/${settings.max_credits} credits. Adding ${newCourseCredits} more would go over the maximum.`);
      return res.redirect('/sis/my/registration');
    }

















    const existing = await pool.query(`SELECT id FROM course_registrations WHERE student_id = $1 AND course_id = $2`, [req.session.user.id, courseId]);
    if (existing.rows.length === 0) {
      await pool.query(`INSERT INTO course_registrations (student_id, course_id, status) VALUES ($1, $2, 'draft')`, [req.session.user.id, courseId]);
      req.flash('success', 'Course added to cart.');
    }
    
    res.redirect('/sis/my/registration');
  } catch (err) { 
    res.status(500).send("Error adding: " + err.message); 
  }
});

app.post('/sis/my/registration/remove', requireRole('student'), async (req, res) => {
  try {
    await pool.query(`DELETE FROM course_registrations WHERE id = $1 AND student_id = $2 AND status = 'draft'`, [Number(req.body.cart_id), req.session.user.id]);
    res.redirect('/sis/my/registration');
  } catch (err) { res.status(500).send("Error removing: " + err.message); }
});

app.post('/sis/my/registration/submit', requireRole('student'), async (req, res) => {
  try {
    // ✅ NEW: Enforce min credit limit before submission
    const settingsRes = await pool.query(`SELECT * FROM registration_settings LIMIT 1`);
    const settings = settingsRes.rows[0] || { min_credits: 12, max_credits: 21 };
    
    const cartRes = await pool.query(`
      SELECT COALESCE(SUM(c.credits), 0) as total_credits
      FROM course_registrations cr
      JOIN courses c ON c.id = cr.course_id
      WHERE cr.student_id = $1 AND cr.status = 'draft'
    `, [req.session.user.id]);
    const cartCredits = Number(cartRes.rows[0].total_credits);
    
    if (cartCredits < settings.min_credits) {
      req.flash('error', `Cannot submit: You have ${cartCredits} credits but need at least ${settings.min_credits} to submit your registration.`);
      return res.redirect('/sis/my/registration');
    }
    
    await pool.query(`UPDATE course_registrations SET status = 'pending_advisor' WHERE student_id = $1 AND status = 'draft'`, [req.session.user.id]);
    req.flash('success', 'Registration submitted to your advisor for review.');
    res.redirect('/sis/my/registration');
  } catch (err) { res.status(500).send("Error submitting: " + err.message); }
});





// ============================================================
// STUDENT GUIDANCE REQUESTS
// ============================================================

const guidanceRequestTypes = [
  'Application Status',
  'Acceptance Letter',
  'Scholarship Application',
  'Transfer Credit',
  'Visa/Residence Permit',
  'Health Insurance',
  'Embassy Letter',
  'Airport Pickup',
  'Orientation & Welcome',
  'Dormitory Check-in',
  'SIM Card & Bank Account',
  'Erasmus & Exchange'
];

// Display the student's guidance requests
app.get('/sis/my/guidance', requireRole('student'), async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT *
       FROM guidance_requests
       WHERE student_id = $1
       ORDER BY created_at DESC NULLS LAST`,
      [req.session.user.id]
    );

    const requests = result.rows.map(r => ({
      ...r,
      description: r.description || '',
      status: r.status || 'pending',
      assigned_department: r.assigned_department || 'Unassigned',
      student_attachment: r.student_attachment
        ? (/^https?:\/\//i.test(r.student_attachment)
            ? r.student_attachment
            : `/sis/my/guidance/attachment/${r.id}`)
        : null
    }));

    res.render('student-guidance', {
      user: req.session.user,
      requests
    });
  } catch (err) {
    console.error('Student guidance loading error:', err);
    res.status(500).send('Unable to load guidance requests.');
  }
});

// Submit a new guidance request
app.post(
  '/sis/my/guidance/request',
  requireRole('student'),
  upload.single('attachment'),
  async (req, res) => {
    let uploadedPath = null;

    try {
      const requestType = String(req.body.request_type || '').trim();
      const description = String(req.body.description || '').trim();

      if (!guidanceRequestTypes.includes(requestType)) {
        return res.status(400).send('Invalid guidance request type.');
      }

      if (!description) {
        return res.status(400).send('Please provide a request description.');
      }

      let attachmentPath = null;

      if (req.file) {
        const bucket = process.env.SUPABASE_GUIDANCE_BUCKET;

        if (!supabase || !bucket) {
          return res.status(503).send(
            'Attachment storage is not configured. Please contact the administrator.'
          );
        }

        const allowedTypes = [
          'application/pdf',
          'image/png',
          'image/jpeg'
        ];

        if (!allowedTypes.includes(req.file.mimetype)) {
          return res.status(400).send('Only PDF, PNG and JPG files are allowed.');
        }

        const extension = req.file.originalname.split('.').pop().toLowerCase();

        if (!['pdf', 'png', 'jpg', 'jpeg'].includes(extension)) {
          return res.status(400).send('Invalid attachment extension.');
        }

        uploadedPath =
          `${req.session.user.id}/${Date.now()}-${Math.random().toString(36).slice(2)}.${extension}`;

        const uploadResult = await supabase.storage
          .from(bucket)
          .upload(uploadedPath, req.file.buffer, {
            contentType: req.file.mimetype,
            upsert: false
          });

        if (uploadResult.error) {
          throw uploadResult.error;
        }

        attachmentPath = uploadedPath;
      }

      await pool.query(
        `INSERT INTO guidance_requests
          (student_id, request_type, description, status,
           student_attachment, created_at)
         VALUES ($1, $2, $3, 'pending', $4, NOW())`,
        [
          req.session.user.id,
          requestType,
          description,
          attachmentPath
        ]
      );

      req.flash('success', 'Your guidance request was submitted successfully.');
      return res.redirect('/sis/my/guidance');

    } catch (err) {
      console.error('Guidance request submission error:', err);

      if (uploadedPath && supabase && process.env.SUPABASE_GUIDANCE_BUCKET) {
        await supabase.storage
          .from(process.env.SUPABASE_GUIDANCE_BUCKET)
          .remove([uploadedPath])
          .catch(() => {});
      }

      res.status(500).send('Unable to submit your guidance request.');
    }
  }
);



// ======================================================
// STUDENT COURSE WITHDRAWAL
// ======================================================

// Display the student's eligible courses and withdrawal history
app.get('/sis/my/withdrawal', requireRole('student'), async (req, res) => {
  try {
    const studentId = req.session.user.id;

    // Get courses in which the student is officially enrolled
    const coursesResult = await pool.query(`
      SELECT DISTINCT
        x.registration_id,
        x.course_id,
        x.section_id,
        c.code,
        c.title,
        c.credits,
        s.group_name
      FROM (
        SELECT
          NULL::INTEGER AS registration_id,
          e.course_id,
          e.section_id
        FROM enrollments e
        WHERE e.user_id = $1
          AND e.section_id IS NOT NULL

        UNION

        SELECT
          cr.id AS registration_id,
          cr.course_id,
          cr.section_id
        FROM course_registrations cr
        WHERE cr.student_id = $1
          AND cr.status = 'approved'
          AND cr.section_id IS NOT NULL
      ) x
      JOIN courses c ON c.id = x.course_id
      JOIN course_sections s ON s.id = x.section_id
      ORDER BY c.code ASC
    `, [studentId]);

    // Get the student's previous withdrawal requests
    const requestsResult = await pool.query(`
      SELECT
        w.*,
        c.code AS course_code,
        c.title AS course_name,
        s.group_name
      FROM course_withdrawals w
      JOIN courses c ON c.id = w.course_id
      LEFT JOIN course_sections s ON s.id = w.section_id
      WHERE w.student_id = $1
      ORDER BY w.requested_at DESC
    `, [studentId]);

    const successMessages = req.flash('success');
    const errorMessages = req.flash('error');

    res.render('student-withdrawal', {
      user: req.session.user,
      enrolledCourses: coursesResult.rows,
      courses: coursesResult.rows,
      requests: requestsResult.rows,
      flash: {
        success: successMessages,
        error: errorMessages
      },
      error: errorMessages[0] || null
    });

  } catch (err) {
    console.error('Student withdrawal page error:', err);
    res.status(500).send('Unable to load the course withdrawal page.');
  }
});


// Submit a new course withdrawal request
app.post(
  '/sis/my/withdrawal/submit',
  requireRole('student'),
  upload.single('attachment'),
  async (req, res) => {

    let uploadedPath = null;
    let client = null;

    try {
      const studentId = req.session.user.id;
      const sectionId = Number(req.body.section_id);
      const reason = String(req.body.reason || '').trim();

      if (!Number.isInteger(sectionId) || sectionId <= 0) {
        req.flash('error', 'Please select a valid course.');
        return res.redirect('/sis/my/withdrawal');
      }

      if (reason.length < 15) {
        req.flash('error', 'Please provide a reason of at least 15 characters.');
        return res.redirect('/sis/my/withdrawal');
      }

      if (reason.length > 2000) {
        req.flash('error', 'Your explanation is too long. Maximum 2000 characters.');
        return res.redirect('/sis/my/withdrawal');
      }

      // Confirm that this student is officially enrolled in this section.
      const registrationResult = await pool.query(`
        SELECT
          x.registration_id,
          x.course_id,
          x.section_id
        FROM (
          SELECT
            NULL::INTEGER AS registration_id,
            e.course_id,
            e.section_id
          FROM enrollments e
          WHERE e.user_id = $1
            AND e.section_id = $2

          UNION ALL

          SELECT
            cr.id AS registration_id,
            cr.course_id,
            cr.section_id
          FROM course_registrations cr
          WHERE cr.student_id = $1
            AND cr.section_id = $2
            AND cr.status = 'approved'
        ) x
        LIMIT 1
      `, [studentId, sectionId]);

      if (registrationResult.rows.length === 0) {
        req.flash('error', 'You are not officially enrolled in the selected course section.');
        return res.redirect('/sis/my/withdrawal');
      }

      const registration = registrationResult.rows[0];

      // Prevent multiple active withdrawal requests for the same section.
      const duplicateResult = await pool.query(`
        SELECT id
        FROM course_withdrawals
        WHERE student_id = $1
          AND course_id = $2
          AND section_id = $3
          AND status NOT IN ('rejected', 'processed', 'cancelled')
        LIMIT 1
      `, [studentId, registration.course_id, sectionId]);

      if (duplicateResult.rows.length > 0) {
        req.flash('error', 'You already have an active withdrawal request for this course.');
        return res.redirect('/sis/my/withdrawal');
      }

      // Upload optional attachment to the dedicated withdrawal bucket.
      let attachmentPath = null;

      if (req.file) {
        const bucket = process.env.SUPABASE_WITHDRAWAL_BUCKET;

        if (!supabase || !bucket) {
          req.flash('error', 'Withdrawal document storage is not configured. Please contact the administrator.');
          return res.redirect('/sis/my/withdrawal');
        }

        const allowedTypes = [
          'application/pdf',
          'image/png',
          'image/jpeg'
        ];

        if (!allowedTypes.includes(req.file.mimetype)) {
          req.flash('error', 'Only PDF, PNG and JPG documents are accepted.');
          return res.redirect('/sis/my/withdrawal');
        }

        const extension = String(req.file.originalname.split('.').pop()).toLowerCase();

        if (!['pdf', 'png', 'jpg', 'jpeg'].includes(extension)) {
          req.flash('error', 'The uploaded file extension is not supported.');
          return res.redirect('/sis/my/withdrawal');
        }

        uploadedPath =
          `${studentId}/${Date.now()}-${Math.random().toString(36).slice(2)}.${extension}`;

        const uploadResult = await supabase.storage
          .from(bucket)
          .upload(uploadedPath, req.file.buffer, {
            contentType: req.file.mimetype,
            upsert: false
          });

        if (uploadResult.error) {
          throw uploadResult.error;
        }

        attachmentPath = uploadedPath;
      }

      // Save the withdrawal request and its audit event together.
      client = await pool.connect();

      await client.query('BEGIN');

      const insertResult = await client.query(`
        INSERT INTO course_withdrawals (
          student_id,
          course_id,
          registration_id,
          section_id,
          reason,
          attachment_url,
          finance_required,
          status,
          requested_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, FALSE, 'advisor_review', NOW())
        RETURNING id
      `, [
        studentId,
        registration.course_id,
        registration.registration_id,
        sectionId,
        reason,
        attachmentPath
      ]);

      const withdrawalId = insertResult.rows[0].id;

      await client.query(`
        INSERT INTO course_withdrawal_history (
          withdrawal_id,
          actor_id,
          actor_role,
          action,
          previous_status,
          new_status,
          description,
          created_at
        )
        VALUES ($1, $2, 'student', 'submitted', NULL, 'advisor_review',
                'Student submitted a course withdrawal request.', NOW())
      `, [withdrawalId, studentId]);

      await client.query('COMMIT');

      req.flash('success', 'Your withdrawal request has been submitted successfully.');
      return res.redirect('/sis/my/withdrawal');

    } catch (err) {
      if (client) {
        await client.query('ROLLBACK').catch(() => {});
      }

      console.error('Course withdrawal submission error:', err);

      // Remove the uploaded document if the database operation failed.
      if (
        uploadedPath &&
        supabase &&
        process.env.SUPABASE_WITHDRAWAL_BUCKET
      ) {
        await supabase.storage
          .from(process.env.SUPABASE_WITHDRAWAL_BUCKET)
          .remove([uploadedPath])
          .catch(() => {});
      }

      req.flash('error', 'Unable to submit your withdrawal request. Please try again.');
      return res.redirect('/sis/my/withdrawal');

    } finally {
      if (client) client.release();
    }
  }
);



/* =========================================================
   STUDENT RESPONSE TO WITHDRAWAL INFORMATION REQUEST
========================================================= */

app.post(
  '/sis/my/withdrawal/:id/respond',
  requireRole('student'),
  async (req, res) => {
    const withdrawalId = Number.parseInt(req.params.id, 10);
    const studentId = req.session?.user?.id || req.user?.id;
    const response = String(req.body.student_response || '').trim();

    if (!Number.isInteger(withdrawalId) || withdrawalId < 1) {
      return res.status(400).send('Invalid withdrawal request.');
    }

    if (!studentId) {
      return res.status(401).send('Please sign in again.');
    }

    if (response.length < 10 || response.length > 2000) {
      return res.status(400).send(
        'Your response must contain between 10 and 2000 characters.'
      );
    }

    let client;

    try {
      client = await pool.connect();
      await client.query('BEGIN');

      const result = await client.query(
        `SELECT *
         FROM course_withdrawals
         WHERE id = $1
           AND student_id = $2
         FOR UPDATE`,
        [withdrawalId, studentId]
      );

      if (!result.rows.length) {
        await client.query('ROLLBACK');
        return res.status(404).send('Withdrawal request not found.');
      }

      const withdrawal = result.rows[0];

      if (withdrawal.status !== 'student_action_required') {
        await client.query('ROLLBACK');
        return res.status(409).send(
          'This request is not currently waiting for a student response.'
        );
      }

     const returnStatus = {
  advisor: 'advisor_review',
  department_head: 'hod_review',
  finance: 'finance_review',
  finance_staff: 'finance_review',
  registrar: 'registrar_review'
}[String(withdrawal.information_requested_by || '').toLowerCase()];

      if (!returnStatus) {
        await client.query('ROLLBACK');
        return res.status(409).send(
          'The department requesting information could not be identified.'
        );
      }

      await client.query(
        `UPDATE course_withdrawals
         SET student_response = $1,
             student_responded_at = NOW(),
             status = $2,
             updated_at = NOW()
         WHERE id = $3`,
        [response, returnStatus, withdrawalId]
      );

      await client.query(
        `INSERT INTO course_withdrawal_history
          (withdrawal_id, action, actor_id, actor_role,
           previous_status, new_status, description)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          withdrawalId,
          'student_information_submitted',
          studentId,
          'student',
          'student_action_required',
          returnStatus,
          response
        ]
      );

      await client.query('COMMIT');

      return res.redirect('/sis/my/withdrawal');
    } catch (err) {
      if (client) {
        try {
          await client.query('ROLLBACK');
        } catch (rollbackError) {
          console.error('Student response rollback error:', rollbackError);
        }
      }

      console.error('Student withdrawal response error:', err);
      return res.status(500).send('Unable to submit your response.');
    } finally {
      if (client) client.release();
    }
  }
);



// Secure access to a student's private attachment
app.get(
  '/sis/my/guidance/attachment/:id',
  requireRole('student'),
  async (req, res) => {
    try {
      const result = await pool.query(
        `SELECT student_attachment
         FROM guidance_requests
         WHERE id = $1 AND student_id = $2`,
        [req.params.id, req.session.user.id]
      );

      if (!result.rows.length || !result.rows[0].student_attachment) {
        return res.status(404).send('Attachment not found.');
      }

      const attachment = result.rows[0].student_attachment;

      if (/^https?:\/\//i.test(attachment)) {
        return res.redirect(attachment);
      }

      const bucket = process.env.SUPABASE_GUIDANCE_BUCKET;

      if (!supabase || !bucket) {
        return res.status(503).send('Attachment storage unavailable.');
      }

      const signed = await supabase.storage
        .from(bucket)
        .createSignedUrl(attachment, 60);

      if (signed.error) throw signed.error;

      res.redirect(signed.data.signedUrl);

    } catch (err) {
      console.error('Guidance attachment error:', err);
      res.status(500).send('Unable to open attachment.');
    }
  }
);



// ============================================
// --- STUDENT: DOCUMENT REQUESTS ---
// ============================================
app.get('/sis/my/documents', requireRole('student'), async (req, res) => {
  try {
    await pool.query(`UPDATE document_requests SET seen_by_student = true WHERE student_id = $1 AND status != 'pending'`, [req.session.user.id]);
    const requestsRes = await pool.query(`SELECT * FROM document_requests WHERE student_id = $1 ORDER BY requested_at DESC`, [req.session.user.id]);
    res.render('student-documents', { user: req.session.user, requests: requestsRes.rows });
  } catch (err) { res.status(500).send("Error: " + err.message); }
});

app.post('/sis/my/documents/request', requireRole('student'), async (req, res) => {
  const { document_type, notes } = req.body;
  try {
    await pool.query(`INSERT INTO document_requests (student_id, document_type, status, notes) VALUES ($1, $2, 'pending', $3)`, [req.session.user.id, document_type, notes || null]);
    req.flash('success', 'Document request submitted successfully.');
    res.redirect('/sis/my/documents');
  } catch (err) { res.status(500).send("Error: " + err.message); }
});

app.get('/sis/my/documents/view/:id', requireRole('student'), async (req, res) => {
  try {
    const reqRes = await pool.query(`SELECT * FROM document_requests WHERE id = $1 AND student_id = $2 AND status = 'ready'`, [req.params.id, req.session.user.id]);
    if (reqRes.rows.length === 0) return res.send("Document not ready or unauthorized.");

    const profileRes = await pool.query(`SELECT u.full_name, u.username, u.email, sp.admission_number, sp.class_level, sp.current_semester FROM users u JOIN student_profiles sp ON sp.user_id = u.id WHERE u.id = $1`, [req.session.user.id]);
    const coursesRes = await pool.query(`SELECT c.code, c.title, c.credits, g.midterm_grade, g.final_grade, g.letter_grade, g.gpa_points FROM enrollments e JOIN courses c ON c.id = e.course_id LEFT JOIN grades g ON g.student_id = e.user_id AND g.section_id = e.section_id WHERE e.user_id = $1`, [req.session.user.id]);

    res.render('document-template', { user: req.session.user, profile: profileRes.rows[0], courses: coursesRes.rows, document: reqRes.rows[0], today: new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }) });
  } catch (err) { res.status(500).send("Error: " + err.message); }
});

// ============================================

// ============================================
// --- STUDENT: COURSE ANNOUNCEMENTS ---
// ============================================

app.get('/sis/my/announcements', requireRole('student'), async (req, res) => {
  try {
    await pool.query(`
      UPDATE users
      SET last_announcements_view_at = NOW()
      WHERE id = $1
    `, [req.session.user.id]);

    const announcementsRes = await pool.query(`
      SELECT
        ca.id,
        ca.title,
        ca.message,
        ca.created_at,
        c.code AS course_code,
        c.title AS course_title,
        u.full_name AS teacher_name
      FROM course_announcements ca
      JOIN course_sections s ON s.id = ca.section_id
      JOIN courses c ON c.id = s.course_id
      JOIN enrollments e
        ON e.section_id = s.id
       AND e.user_id = $1
       AND e.status = 'enrolled'
      LEFT JOIN users u ON u.id = ca.teacher_id
      ORDER BY ca.created_at DESC, ca.id DESC
    `, [req.session.user.id]);

    res.render('student-announcements', {
      user: req.session.user,
      announcements: announcementsRes.rows
    });
  } catch (err) {
    console.error('Student Announcements Error:', err);
    res.status(500).send('Unable to load announcements.');
  }
});

// --- STUDENT FINANCE & SCHOLARSHIP ENGINE ---
// ============================================
app.get('/sis/my/finance', requireRole('student'), async (req, res) => {
  try {
    // 1. STUDENT PROFILE
    const profileRes = await pool.query(`SELECT u.full_name, u.username, sp.class_level, sp.current_semester, sp.is_international, sp.high_school_gpa FROM users u JOIN student_profiles sp ON sp.user_id = u.id WHERE u.id = $1`, [req.session.user.id]);
    const student = profileRes.rows[0];

    // 2. SCHOLARSHIP ENGINE
    let scholarshipPercentage = 0;
    let scholarshipName = 'None';
    if (student.is_international) { scholarshipPercentage = 50; scholarshipName = 'International Scholarship'; }
    if (student.high_school_gpa >= 3.0 && student.high_school_gpa < 3.5) { scholarshipPercentage = 75; scholarshipName = 'Honor Scholarship'; }
    if (student.high_school_gpa >= 3.5 && student.high_school_gpa < 3.8) { scholarshipPercentage = 90; scholarshipName = 'High Honor Scholarship'; }
    if (student.high_school_gpa >= 3.8) { scholarshipPercentage = 100; scholarshipName = 'Full Merit Scholarship'; }

    // 3. CURRENT SEMESTER FEE
    const feeRes = await pool.query(`SELECT amount FROM fee_structure WHERE LOWER(program) = LOWER($1) AND semester = $2 LIMIT 1`, [student.class_level, student.current_semester]);
    const baseTuition = feeRes.rows.length > 0 ? Number(feeRes.rows[0].amount) : 0;
    const scholarshipAmount = (baseTuition * scholarshipPercentage) / 100;
    const netTuition = baseTuition - scholarshipAmount;

    // 4. NEXT SEMESTER FEE (Approaching Debt)
    const nextSem = Number(student.current_semester) + 1;
    const nextFeeRes = await pool.query(`SELECT amount FROM fee_structure WHERE LOWER(program) = LOWER($1) AND semester = $2 LIMIT 1`, [student.class_level, nextSem]);
    const nextBaseTuition = nextFeeRes.rows.length > 0 ? Number(nextFeeRes.rows[0].amount) : 0;
    const nextNetTuition = nextBaseTuition - ((nextBaseTuition * scholarshipPercentage) / 100);

    // 5. PAYMENTS
    const paidRes = await pool.query(`SELECT COALESCE(SUM(amount), 0) as total FROM payments WHERE student_id = $1`, [req.session.user.id]);
    const totalPaid = Number(paidRes.rows[0].total);

    // 6. BUILD TRANSACTIONS LEDGER
    const paymentsRes = await pool.query(`SELECT id, amount, created_at FROM payments WHERE student_id = $1`, [req.session.user.id]);
    
    let transactions = paymentsRes.rows.map(p => ({
      date: new Date(p.created_at).toLocaleDateString('en-GB').replace(/\//g, '.'),
      type: 'Payment',
      description: 'PAYMENT',
      charges: null,
      payments: Number(p.amount),
      installment: '-',
      term: '-',
      created_at: new Date(p.created_at).toLocaleString('en-GB')
    }));

    if (netTuition > 0) {
      transactions.push({
        date: new Date().toLocaleDateString('en-GB').replace(/\//g, '.'),
        type: 'Invoice',
        description: 'EDUCATION FEE, REGISTRATION FEE',
        charges: netTuition,
        payments: null,
        installment: '1. Installment',
        term: `2026-27 Fall (Term Based)`,
        created_at: new Date().toLocaleString('en-GB')
      });
    }
    
    transactions.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));

    // 7. INSTALLMENT REQUESTS
    const instRes = await pool.query(`SELECT * FROM installment_requests WHERE student_id = $1 ORDER BY created_at DESC`, [req.session.user.id]);
    const installments = instRes.rows;
    const hasApprovedInstallment = installments.some(i => i.status === 'approved');

        // 8. DEBT MATH (aggregated from semester_invoices)
    const allInvoicesRes = await pool.query(`
            SELECT semester_number, net_amount, paid_amount, status, 
             base_amount, scholarship_amount, academic_year 
      FROM semester_invoices 
      WHERE student_id = $1 
      ORDER BY semester_number ASC
    `, [req.session.user.id]);
    const invoices = allInvoicesRes.rows;
    
    let currentDebt = 0;
    let approachingDebt = 0;
    let pastDueDebt = 0;
    
    invoices.forEach(inv => {
            const remaining = Math.round((Number(inv.net_amount) - Number(inv.paid_amount)) * 100) / 100;
      if (remaining < 0.01) return;
      if (Number(inv.semester_number) === Number(student.current_semester)) {
        currentDebt += remaining;
      } else if (Number(inv.semester_number) > Number(student.current_semester)) {
        approachingDebt += remaining;
      } else {
        pastDueDebt += remaining;
      }
    });
    
    const totalDebt = pastDueDebt + currentDebt + approachingDebt;

    // 9. AUTO-FLAG OVERDUE PAYMENTS
    await pool.query(`
      UPDATE installment_schedules 
      SET status = 'overdue' 
      WHERE student_id = $1 AND status = 'unpaid' AND due_date < CURRENT_DATE
    `, [req.session.user.id]);

    // 10. CALCULATE OVERDUE AMOUNT
    const overdueRes = await pool.query(`
      SELECT COALESCE(SUM(amount), 0) as total_overdue
      FROM installment_schedules 
      WHERE student_id = $1 AND status = 'overdue'
    `, [req.session.user.id]);
    const overdueAmount = Number(overdueRes.rows[0].total_overdue);

    // 11. SEMESTER CALENDAR DATES
    const semRes = await pool.query(`SELECT semester_start_date, semester_end_date FROM student_profiles WHERE user_id = $1`, [req.session.user.id]);
    const semesterEndDate = semRes.rows[0]?.semester_end_date || null;
    const semesterStartDate = semRes.rows[0]?.semester_start_date || null;

    // 12. FETCH SCHEDULE
    const scheduleRes = await pool.query(`
      SELECT * FROM installment_schedules 
      WHERE student_id = $1 
      ORDER BY due_date ASC
    `, [req.session.user.id]);

    const hasOverdue = scheduleRes.rows.some(s => s.status === 'overdue');

    // 13. RENDER
    res.render('student-finance', { 
      user: req.session.user, 
      student, 
      baseTuition, 
      scholarshipName, 
      scholarshipPercentage, 
      scholarshipAmount, 
      netTuition, 
      totalPaid, 
            currentDebt: currentDebt > 0 ? currentDebt : 0,
      pastDueDebt: pastDueDebt > 0 ? pastDueDebt : 0,
      approachingDebt,
      totalDebt,
           installments,
      hasApprovedInstallment,
      invoices,
      transactions,
      schedule: scheduleRes.rows,
      hasOverdue,
      overdueAmount,
      semesterEndDate: semesterEndDate ? new Date(semesterEndDate).toISOString().split('T')[0] : null,
      semesterStartDate: semesterStartDate ? new Date(semesterStartDate).toISOString().split('T')[0] : null
    });
  } catch (err) { 
    res.status(500).send("Finance Error: " + err.message); 
  }
});

app.post('/sis/my/finance/installment/request', requireRole('student'), async (req, res) => {
  const { total_amount, installments_count } = req.body;
  try {
    await pool.query(`
      INSERT INTO installment_requests (student_id, total_amount, installments_count, status)
      VALUES ($1, $2, $3, 'pending')
    `, [req.session.user.id, Number(total_amount), Number(installments_count)]);

    req.flash('success', 'Installment request submitted! Awaiting Admin approval.');
    res.redirect('/sis/my/finance');
  } catch (err) {
    res.status(500).send("Installment Error: " + err.message);
  }
});

app.post('/sis/my/finance/pay', requireRole('student'), async (req, res) => {
  const { installment_id, amount } = req.body;
  const client = await pool.connect();
  
  try {
    await client.query('BEGIN');
    
    let payAmount = 0;
    let flashMsg = '';
    
    // If paying a specific installment
    if (installment_id) {
      const schedRes = await client.query(
        `SELECT * FROM installment_schedules WHERE id = $1 AND student_id = $2 AND status != 'paid'`,
        [installment_id, req.session.user.id]
      );
      if (schedRes.rows.length === 0) {
        await client.query('ROLLBACK');
        req.flash('error', 'Installment not found or already paid.');
        return res.redirect('/sis/my/finance');
      }
      payAmount = Number(schedRes.rows[0].amount);
      flashMsg = `Installment paid: $${payAmount.toFixed(2)}`;
      
      // Mark installment as paid
      await client.query(`UPDATE installment_schedules SET status = 'paid' WHERE id = $1`, [installment_id]);
    } else {
      payAmount = Number(amount);
      flashMsg = `Payment of $${payAmount.toFixed(2)} processed successfully.`;
    }
    
    // Record the payment
    await client.query(`INSERT INTO payments (student_id, amount) VALUES ($1, $2)`, [req.session.user.id, payAmount]);
    
    // ============================================
    // ✅ NEW: Apply payment to invoices (FIFO — oldest semester first)
    // ============================================
    const invoicesRes = await client.query(`
      SELECT id, semester_number, net_amount, paid_amount
      FROM semester_invoices
      WHERE student_id = $1 
        AND status != 'paid'
        AND net_amount > paid_amount
      ORDER BY semester_number ASC
    `, [req.session.user.id]);
    
    let remaining = payAmount;
    for (const inv of invoicesRes.rows) {
      if (remaining <= 0) break;
      
      const owed = Number(inv.net_amount) - Number(inv.paid_amount);
      const applyNow = Math.min(remaining, owed);
            const newPaid = Math.round((Number(inv.paid_amount) + applyNow) * 100) / 100;
      const newStatus = newPaid >= Number(inv.net_amount) ? 'paid' : 'partial';
      
      await client.query(`
        UPDATE semester_invoices 
        SET paid_amount = $1, status = $2 
        WHERE id = $3
      `, [newPaid, newStatus, inv.id]);
      
      remaining -= applyNow;
    }
    
    await client.query('COMMIT');
    
    req.flash('success', flashMsg);
    res.redirect('/sis/my/finance');
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(500).send("Payment Error: " + err.message);
  } finally {
    client.release();
  }
});

// ============================================
// --- ADVISOR: MY ADVISEES & ACADEMIC PROGRESS ---
// ============================================
app.get('/sis/advisor/advisees', requireRole('teacher', 'advisor'), async (req, res) => {
  try {
    const adviseesRes = await pool.query(`
      SELECT u.id, u.full_name, u.email, sp.admission_number, sp.class_level, sp.current_semester,
             COALESCE((SELECT ROUND(SUM(g.gpa_points * c.credits) / NULLIF(SUM(c.credits), 0), 2)
                       FROM grades g JOIN course_sections s ON s.id = g.section_id JOIN courses c ON c.id = s.course_id
                       WHERE g.student_id = u.id AND g.is_published = true), 0.00) as cgpa,
             COALESCE((SELECT SUM(c.credits)
                       FROM grades g JOIN course_sections s ON s.id = g.section_id JOIN courses c ON c.id = s.course_id
                       WHERE g.student_id = u.id AND g.letter_grade NOT IN ('F', 'N/A') AND g.is_published = true), 0) as credits_earned
      FROM student_profiles sp
      JOIN users u ON u.id = sp.user_id
      WHERE sp.advisor_id = $1
      ORDER BY u.full_name ASC
    `, [req.session.user.id]);

    const advisees = adviseesRes.rows;
    const totalAdvisees = advisees.length;
    const avgCGPA = totalAdvisees > 0 ? (advisees.reduce((sum, s) => sum + Number(s.cgpa), 0) / totalAdvisees).toFixed(2) : '0.00';
    const atRiskCount = advisees.filter(s => Number(s.cgpa) < 2.0).length;

    res.render('advisor-advisees', { 
      user: req.session.user, 
      advisees, 
      totalAdvisees, 
      avgCGPA, 
      atRiskCount,
      greeting: getGreeting() 
    });
  } catch (err) { res.status(500).send("Advisees Error: " + err.message); }
});

app.get('/sis/advisor/advisees/:student_id', requireRole('teacher', 'advisor'), async (req, res) => {
  try {
    const studentRes = await pool.query(`
      SELECT u.id, u.full_name, u.email, sp.admission_number, sp.class_level, sp.current_semester
      FROM users u JOIN student_profiles sp ON sp.user_id = u.id
      WHERE u.id = $1 AND sp.advisor_id = $2
    `, [req.params.student_id, req.session.user.id]);
    
    if (studentRes.rows.length === 0) return res.redirect('/sis/advisor/advisees');
    const student = studentRes.rows[0];

    const gradesRes = await pool.query(`
      SELECT c.code, c.title, c.credits, c.semester_number, g.letter_grade, g.gpa_points
      FROM grades g
      JOIN course_sections s ON s.id = g.section_id
      JOIN courses c ON c.id = s.course_id
      WHERE g.student_id = $1 AND g.is_published = true
      ORDER BY c.semester_number ASC, c.code ASC
    `, [student.id]);

    const enrollmentsRes = await pool.query(`
      SELECT c.code, c.title, c.credits, s.day_of_week, s.start_time, u.full_name as teacher_name
      FROM enrollments e
      JOIN courses c ON c.id = e.course_id
      LEFT JOIN course_sections s ON s.id = e.section_id
      LEFT JOIN users u ON u.id = s.teacher_id
      WHERE e.user_id = $1
    `, [student.id]);

    let totalPoints = 0, totalCredits = 0;
    gradesRes.rows.forEach(g => {
      totalCredits += Number(g.credits);
      totalPoints += (Number(g.gpa_points) * Number(g.credits));
    });
    const cgpa = totalCredits > 0 ? (totalPoints / totalCredits).toFixed(2) : '0.00';

    const transcript = {};
    gradesRes.rows.forEach(g => {
      const sem = g.semester_number || 1;
      if (!transcript[sem]) transcript[sem] = [];
      transcript[sem].push(g);
    });

    res.render('advisor-student-progress', { 
      user: req.session.user, 
      student, 
      transcript, 
      enrollments: enrollmentsRes.rows,
      cgpa,
      totalCredits,
      greeting: getGreeting() 
    });
  } catch (err) { res.status(500).send("Progress Error: " + err.message); }
});

app.get('/sis/advisor', requireRole('advisor'), async (req, res) => {
  try {
    const adviseesRes = await pool.query(`
      SELECT u.id, u.full_name, sp.admission_number, sp.current_semester,
             COALESCE(ROUND(SUM(g.gpa_points * c.credits) / NULLIF(SUM(c.credits), 0), 2), 0.00) AS cgpa
      FROM student_profiles sp
      JOIN users u ON u.id = sp.user_id
      LEFT JOIN enrollments e ON e.user_id = u.id
      LEFT JOIN courses c ON c.id = e.course_id
      LEFT JOIN grades g ON g.student_id = u.id AND g.section_id = e.section_id AND g.is_published = true
      WHERE sp.advisor_id = $1
      GROUP BY u.id, u.full_name, sp.admission_number, sp.current_semester
    `, [req.session.user.id]);

    const pendingRegs = await pool.query(`SELECT COUNT(*) FROM course_registrations WHERE status = 'pending_advisor'`);
    
    const coursesRes = await pool.query(`
      SELECT s.id as section_id, c.code, c.title, s.group_name, s.day_of_week, s.start_time, 
             (SELECT COUNT(*) FROM enrollments e WHERE e.section_id = s.id) as student_count 
      FROM course_sections s 
      JOIN courses c ON c.id = s.course_id 
      WHERE s.teacher_id = $1
    `, [req.session.user.id]);

    res.render('advisor-dashboard', {
      user: req.session.user,
      advisees: adviseesRes.rows,
      pendingCount: pendingRegs.rows[0].count,
      courses: coursesRes.rows,
      greeting: getGreeting()
    });
  } catch (err) { res.status(500).send("Advisor Dashboard Error: " + err.message); }
});

app.get('/sis/advisor/approvals', requireRole('advisor'), async (req, res) => {
  try {
    const studentsRes = await pool.query(`SELECT u.id, u.full_name, u.username, COUNT(cr.id) as total_courses FROM course_registrations cr JOIN users u ON u.id = cr.student_id WHERE cr.status = 'pending_advisor' GROUP BY u.id, u.full_name, u.username`);
    const coursesRes = await pool.query(`SELECT cr.student_id, c.title, c.code, c.credits FROM course_registrations cr JOIN courses c ON c.id = cr.course_id WHERE cr.status = 'pending_advisor'`);
    res.render('advisor', { user: req.session.user, greeting: getGreeting(), pendingStudents: studentsRes.rows, pendingCourses: coursesRes.rows });
  } catch (err) { res.status(500).send("Advisor Error: " + err.message); }
});

app.post('/sis/advisor/approvals/approve', requireRole('advisor'), async (req, res) => {
  const studentId = Number(req.body.student_id);
  try {
    const courses = await pool.query(`SELECT course_id FROM course_registrations WHERE student_id = $1 AND status = 'pending_advisor'`, [studentId]);
    
    for (const c of courses.rows) {
      const sec = await pool.query(`SELECT id FROM course_sections WHERE course_id = $1 LIMIT 1`, [c.course_id]);
      const sectionId = sec.rows.length > 0 ? sec.rows[0].id : null;
      await pool.query(`INSERT INTO enrollments (user_id, course_id, section_id) VALUES ($1, $2, $3)`, [studentId, c.course_id, sectionId]);
    }
    
    await pool.query(`UPDATE course_registrations SET status = 'approved' WHERE student_id = $1 AND status = 'pending_advisor'`, [studentId]);

    const studentRes = await pool.query(`SELECT email, full_name FROM users WHERE id = $1`, [studentId]);
    
    if (studentRes.rows.length > 0) {
      const student = studentRes.rows[0];
      try {
        await resend.emails.send({
          from: 'LuxMind Registrar <onboarding@resend.dev>',
          to: student.email,
          subject: `Registration Approved - LuxMind SIS`,
          html: `<div style="font-family: Arial, sans-serif; padding: 20px; background: #f7fafd; border: 1px solid #d9e6f2; border-radius: 8px;">
                  <h2 style="color: #0a1e32;">LuxMind University</h2>
                  <p>Dear <strong>${student.full_name}</strong>,</p>
                  <p>Your course registration has been <strong style="color: green;">APPROVED</strong> by your advisor.</p>
                  <p>You can now view your active timetable in the Student Portal.</p>
                  <a href="${process.env.APP_URL}/sis/my/timetable" style="display: inline-block; padding: 12px 24px; background: #0a1e32; color: #fff; text-decoration: none; border-radius: 6px; margin-top: 15px;">View Timetable</a>
                 </div>`
        });
      } catch (mailErr) { console.error('Resend API Error:', mailErr); }
    }

    req.flash('success', 'Registration approved and student notified via email.');

    await pool.query(`
      INSERT INTO audit_logs (user_id, action, details) 
      VALUES ($1, 'REG_APPROVED', 'Approved course registration for student ID ${studentId}')
    `, [req.session.user.id]);

    res.redirect('/sis/advisor/approvals');
  } catch (err) { res.status(500).send("Error approving: " + err.message); }
});



// ============================================================
// DEAN - STAFF ASSIGNMENTS (READ-ONLY OVERSIGHT)
// ============================================================
app.get('/sis/dean/staff-assignments', requireRole('dean'), async (req, res) => {
  try {
    // Get the faculty assigned to the logged-in Dean.
    const facultyResult = await pool.query(`
      SELECT id, name, code
      FROM faculties
      WHERE dean_id = $1
      LIMIT 1
    `, [req.session.user.id]);

    if (!facultyResult.rows.length) {
      req.flash('error', 'No faculty is assigned to your Dean account.');
      return res.redirect('/sis/dean');
    }

    const faculty = facultyResult.rows[0];

    // Retrieve all semester advisor records in this faculty.
    const result = await pool.query(`
      SELECT
        d.id AS department_id,
        d.name AS department_name,
        d.code AS department_code,
        a.id AS assignment_id,
        a.semester_number,
        a.advisor_name,
        a.is_placeholder,
        a.updated_at
      FROM departments d
      LEFT JOIN department_semester_advisors a
        ON a.department_id = d.id
      WHERE d.faculty_id = $1
      ORDER BY d.name ASC, a.semester_number ASC
    `, [faculty.id]);

    const assignments = result.rows;

    // Calculate oversight statistics.
    const stats = {
      departments: new Set(
        assignments.map(a => a.department_id)
      ).size,

      assignments: assignments.filter(
        a => a.assignment_id !== null
      ).length,

      assigned: assignments.filter(
        a => a.assignment_id !== null && !a.is_placeholder
      ).length,

      placeholders: assignments.filter(
        a => a.assignment_id !== null && a.is_placeholder
      ).length
    };

    res.render('dean-staff-assignments', {
      user: req.session.user,
      faculty,
      assignments,
      stats
    });

  } catch (err) {
    console.error('Dean Staff Assignments Error:', err);
    res.status(500).send('Staff Assignments Error: ' + err.message);
  }
});



// ============================================
// --- DEAN PORTAL ---
// ============================================
app.get('/sis/dean', requireRole('dean'), async (req, res) => {
  try {
    // 1. Find the faculty assigned to the logged-in Dean.
    const deanCheck = await pool.query(`
      SELECT id, name, code, description
      FROM faculties
      WHERE dean_id = $1
      LIMIT 1
    `, [req.session.user.id]);

    if (deanCheck.rows.length === 0) {
      req.flash('error', 'You are not assigned as a Dean of any faculty.');
      return res.redirect('/sis/faculty');
    }

    const faculty = deanCheck.rows[0];

    // 2. Faculty statistics.
    const statsRes = await pool.query(`
      SELECT
        (SELECT COUNT(*) FROM departments
         WHERE faculty_id = $1) AS department_count,

        (SELECT COUNT(*) FROM users
         WHERE faculty_id = $1 AND role = 'student') AS student_count,

        (SELECT COUNT(*) FROM users
         WHERE faculty_id = $1
         AND role IN ('teacher', 'advisor', 'department_head')) AS staff_count,

        (SELECT COUNT(*) FROM users
         WHERE faculty_id = $1 AND role = 'teacher') AS teacher_count,

        (SELECT COUNT(*) FROM users
         WHERE faculty_id = $1 AND role = 'advisor') AS advisor_count,

        (SELECT COUNT(*) FROM users
         WHERE faculty_id = $1 AND role = 'department_head') AS department_head_count,

        (SELECT COUNT(*) FROM courses
         WHERE faculty_id = $1) AS course_count
    `, [faculty.id]);

    // 3. Departments and their Department Heads.
    const departmentsRes = await pool.query(`
      SELECT
        d.id,
        d.name,
        d.code,
        u.full_name AS head_name,
        u.username AS head_username
      FROM departments d
      LEFT JOIN users u ON u.id = d.head_id
      WHERE d.faculty_id = $1
      ORDER BY d.name
    `, [faculty.id]);

    // 4. Students belonging to this faculty.
    const studentsRes = await pool.query(`
      SELECT
        id,
        full_name,
        username,
        department_id
      FROM users
      WHERE faculty_id = $1 AND role = 'student'
      ORDER BY full_name
      LIMIT 100
    `, [faculty.id]);

    // 5. Faculty staff.
    const staffRes = await pool.query(`
      SELECT
        u.id,
        u.full_name,
        u.username,
        u.role,
        d.name AS department_name
      FROM users u
      LEFT JOIN departments d ON d.id = u.department_id
      WHERE u.faculty_id = $1
        AND u.role IN ('teacher', 'advisor', 'department_head')
      ORDER BY u.full_name
    `, [faculty.id]);

    // 6. Faculty courses.
    const coursesRes = await pool.query(`
      SELECT code, title
      FROM courses
      WHERE faculty_id = $1
      ORDER BY title
    `, [faculty.id]);

    // 7. Recent academic activity.
    const activityRes = await pool.query(`
      SELECT
        CONCAT('Grade recorded: ', g.letter_grade) AS title,
        CONCAT(u.full_name, ' - ', c.code, ' ', c.title) AS description,
        g.created_at
      FROM grades g
      JOIN course_sections s ON s.id = g.section_id
      JOIN courses c ON c.id = s.course_id
      JOIN users u ON u.id = g.student_id
      WHERE c.faculty_id = $1
        AND g.letter_grade IS NOT NULL
      ORDER BY g.created_at DESC
      LIMIT 10
    `, [faculty.id]);

    // 8. Announcements placeholder.
    const announcements = [];

    // 9. Render the Dean dashboard.
    res.render('dean-dashboard', {
      user: req.session.user,
      faculty,
      stats: statsRes.rows[0],
      departments: departmentsRes.rows,
      students: studentsRes.rows,
      staff: staffRes.rows,
      courses: coursesRes.rows,
      activity: activityRes.rows,
      announcements
    });

  } catch (err) {
    console.error('Dean Dashboard Error:', err);
    res.status(500).send('Dean Dashboard Error: ' + err.message);
  }
});



// ============================================
// --- DEAN FACULTY PROFILE ---
// ============================================

app.get('/sis/dean/faculty-profile', requireRole('dean'), async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        id, name, code, description, logo_url,
        contact_email, contact_phone, office_location,
        website, established_year, mission, vision,
        objectives, office_hours
      FROM faculties
      WHERE dean_id = $1
      LIMIT 1
    `, [req.session.user.id]);

    if (result.rows.length === 0) {
      req.flash('error', 'No faculty is assigned to your Dean account.');
      return res.redirect('/sis/dean');
    }

    res.render('dean-faculty-profile', {
      user: req.session.user,
      faculty: result.rows[0],
      success: req.flash('success'),
      error: req.flash('error')
    });

  } catch (err) {
    console.error('Dean Faculty Profile Error:', err);
    res.status(500).send('Faculty Profile Error: ' + err.message);
  }
});

app.post('/sis/dean/faculty-profile', requireRole('dean'), async (req, res) => {
  try {
    const {
      description,
      logo_url,
      contact_email,
      contact_phone,
      office_location,
      website,
      office_hours,
      established_year,
      mission,
      vision,
      objectives
    } = req.body;

    const year = established_year === '' || established_year == null
      ? null
      : Number(established_year);

    if (year !== null &&
        (!Number.isInteger(year) || year < 1 || year > new Date().getFullYear())) {
      req.flash('error', 'Please enter a valid established year.');
      return res.redirect('/sis/dean/faculty-profile');
    }

    const result = await pool.query(`
      UPDATE faculties
      SET
        description = $1,
        logo_url = $2,
        contact_email = $3,
        contact_phone = $4,
        office_location = $5,
        website = $6,
        office_hours = $7,
        established_year = $8,
        mission = $9,
        vision = $10,
        objectives = $11
      WHERE dean_id = $12
      RETURNING id
    `, [
      description || null,
      logo_url || null,
      contact_email || null,
      contact_phone || null,
      office_location || null,
      website || null,
      office_hours || null,
      year,
      mission || null,
      vision || null,
      objectives || null,
      req.session.user.id
    ]);

    if (result.rows.length === 0) {
      req.flash('error', 'No assigned faculty was found. Nothing was saved.');
      return res.redirect('/sis/dean/faculty-profile');
    }

    req.flash('success', 'Faculty profile updated successfully.');
    return res.redirect('/sis/dean/faculty-profile');

  } catch (err) {
    console.error('Dean Faculty Profile Save Error:', err);
    req.flash('error', 'Unable to save faculty profile: ' + err.message);
    return res.redirect('/sis/dean/faculty-profile');
  }
});




// ============================================
// --- DEAN DEPARTMENT HEADS PAGE ---
// ============================================

app.get('/sis/dean/department-heads', requireRole('dean'), async (req, res) => {
  try {
    const facultyResult = await pool.query(`
      SELECT id, name, code
      FROM faculties
      WHERE dean_id = $1
      LIMIT 1
    `, [req.session.user.id]);

    if (!facultyResult.rows.length) {
      req.flash('error', 'No faculty is assigned to your Dean account.');
      return res.redirect('/sis/dean');
    }

    const faculty = facultyResult.rows[0];

    const departmentsResult = await pool.query(`
      SELECT
        d.id,
        d.name,
        d.code,
        d.head_id,
        u.full_name AS head_name,
        u.username AS head_username
      FROM departments d
      LEFT JOIN users u ON u.id = d.head_id
      WHERE d.faculty_id = $1
      ORDER BY d.name
    `, [faculty.id]);

    const candidatesResult = await pool.query(`
      SELECT id, full_name, username, role, department_id
      FROM users
      WHERE faculty_id = $1
        AND role IN ('teacher', 'advisor', 'department_head')
      ORDER BY full_name
    `, [faculty.id]);

    res.render('dean-department-heads', {
      user: req.session.user,
      faculty,
      departments: departmentsResult.rows,
      candidates: candidatesResult.rows,
      success: req.flash('success'),
      error: req.flash('error')
    });

  } catch (err) {
    console.error('Dean Department Heads Error:', err);
    res.status(500).send('Department Heads Error: ' + err.message);
  }
});
// ============================================
// --- DEAN DEPARTMENT MANAGEMENT ---
// ============================================

// Display Department Management
app.get('/sis/dean/departments', requireRole('dean'), async (req, res) => {
  try {
    // Identify the faculty assigned to this Dean.
    const facultyRes = await pool.query(
      `SELECT id, name, code
       FROM faculties
       WHERE dean_id = $1
       LIMIT 1`,
      [req.session.user.id]
    );

    if (facultyRes.rows.length === 0) {
      return res.status(403).send('No faculty is assigned to your Dean account.');
    }

    const faculty = facultyRes.rows[0];

    // Load departments and their statistics.
    const departmentsRes = await pool.query(`
      SELECT
        d.id,
        d.name,
        d.code,
        d.head_id,
        u.full_name AS head_name,
        u.username AS head_username,

        (SELECT COUNT(*)
         FROM users s
         WHERE s.department_id = d.id
         AND s.role = 'student') AS student_count,

        (SELECT COUNT(*)
         FROM users st
         WHERE st.department_id = d.id
         AND st.role IN ('teacher', 'advisor', 'department_head')) AS staff_count

      FROM departments d
      LEFT JOIN users u ON u.id = d.head_id
      WHERE d.faculty_id = $1
      ORDER BY d.name
    `, [faculty.id]);

    // Only staff belonging to this faculty can become Department Heads.
    const candidatesRes = await pool.query(`
      SELECT id, full_name, username, role
      FROM users
      WHERE faculty_id = $1
      AND role IN ('teacher', 'advisor', 'department_head')
      ORDER BY full_name
    `, [faculty.id]);

    const departments = departmentsRes.rows;

    const stats = {
      total: departments.length,
      assigned: departments.filter(d => d.head_id !== null).length,
      unassigned: departments.filter(d => d.head_id === null).length,
      students: departments.reduce((sum, d) => sum + Number(d.student_count), 0),
      staff: departments.reduce((sum, d) => sum + Number(d.staff_count), 0)
    };

    res.render('dean-departments', {
      user: req.session.user,
      faculty,
      departments,
      candidates: candidatesRes.rows,
      stats
    });

  } catch (err) {
    console.error('Dean Departments Error:', err);
    res.status(500).send('Unable to load Department Management.');
  }
});


// Create a Department
app.post('/sis/dean/departments/new', requireRole('dean'), async (req, res) => {
  try {
    const { name, code } = req.body;

    if (!name || !name.trim()) {
      req.flash('error', 'Department name is required.');
      return res.redirect('/sis/dean/departments');
    }

    const facultyRes = await pool.query(
      `SELECT id FROM faculties WHERE dean_id = $1 LIMIT 1`,
      [req.session.user.id]
    );

    if (facultyRes.rows.length === 0) {
      return res.status(403).send('No faculty is assigned to your account.');
    }

    await pool.query(`
      INSERT INTO departments (faculty_id, name, code)
      VALUES ($1, $2, $3)
    `, [
      facultyRes.rows[0].id,
      name.trim(),
      code && code.trim() ? code.trim() : null
    ]);

    req.flash('success', 'Department created successfully.');
    res.redirect('/sis/dean/departments');

  } catch (err) {
    console.error('Create Department Error:', err);
    req.flash('error', 'Unable to create department: ' + err.message);
    res.redirect('/sis/dean/departments');
  }
});


// Edit Department Details
app.post('/sis/dean/departments/:deptId/edit', requireRole('dean'), async (req, res) => {
  try {
    const { name, code } = req.body;
    const departmentId = Number(req.params.deptId);

    if (!Number.isInteger(departmentId) || departmentId <= 0) {
      return res.status(400).send('Invalid department.');
    }

    if (!name || !name.trim()) {
      req.flash('error', 'Department name is required.');
      return res.redirect('/sis/dean/departments');
    }

    const result = await pool.query(`
      UPDATE departments d
      SET name = $1, code = $2
      FROM faculties f
      WHERE d.id = $3
      AND d.faculty_id = f.id
      AND f.dean_id = $4
      RETURNING d.id
    `, [
      name.trim(),
      code && code.trim() ? code.trim() : null,
      departmentId,
      req.session.user.id
    ]);

    if (result.rows.length === 0) {
      return res.status(404).send('Department not found in your faculty.');
    }

    req.flash('success', 'Department details updated successfully.');
    res.redirect('/sis/dean/departments');

  } catch (err) {
    console.error('Edit Department Error:', err);
    req.flash('error', 'Unable to update department: ' + err.message);
    res.redirect('/sis/dean/departments');
  }
});

// ============================================
// DEAN: CREATE OR REPLACE DEPARTMENT HEAD ACCOUNT
// ============================================

app.post(
  '/sis/dean/department-heads/create',
  requireRole('dean'),
  async (req, res) => {
    const client = await pool.connect();
    let transactionStarted = false;

    try {
      const fullName = String(req.body.full_name || '').trim();
      const username = String(req.body.username || '').trim();
      const email = String(req.body.email || '').trim().toLowerCase();
      const departmentId = Number(req.body.department_id);
      const defaultPassword = 'password123';

      if (
        !fullName ||
        !username ||
        !Number.isInteger(departmentId) ||
        departmentId <= 0
      ) {
        throw new Error('Enter the full name, username, and department.');
      }

      if (username.length < 3) {
        throw new Error('Username must contain at least 3 characters.');
      }

      const accountEmail = email || `${username}@luxmind.edu`;

      await client.query('BEGIN');
      transactionStarted = true;

      const departmentResult = await client.query(`
        SELECT d.id, d.name, d.faculty_id, d.head_id
        FROM departments d
        JOIN faculties f ON f.id = d.faculty_id
        WHERE d.id = $1
          AND f.dean_id = $2
        FOR UPDATE OF d
      `, [departmentId, req.session.user.id]);

      if (!departmentResult.rows.length) {
        throw new Error('Department not found in your faculty.');
      }

      const department = departmentResult.rows[0];

      const duplicateResult = await client.query(`
        SELECT id
        FROM users
        WHERE LOWER(username) = LOWER($1)
           OR LOWER(email) = LOWER($2)
        LIMIT 1
      `, [username, accountEmail]);

      if (duplicateResult.rows.length) {
        throw new Error('That username or email is already registered.');
      }

      // Restore the previous head's original role if replacing someone.
      if (department.head_id) {
        await client.query(`
          UPDATE users
          SET role = COALESCE(department_head_previous_role, 'teacher'),
              department_head_previous_role = NULL
          WHERE id = $1
            AND role = 'department_head'
        `, [department.head_id]);
      }

      // Create the new Department Head account.
      const userResult = await client.query(`
        INSERT INTO users (
          full_name,
          username,
          email,
          password,
          role,
          faculty_id,
          department_id,
          department_head_previous_role
        )
        VALUES ($1, $2, $3, $4, 'department_head', $5, $6, NULL)
        RETURNING id
      `, [
        fullName,
        username,
        accountEmail,
        defaultPassword,
        department.faculty_id,
        department.id
      ]);

      // Assign the new account, replacing the previous head if necessary.
      await client.query(`
        UPDATE departments
        SET head_id = $1
        WHERE id = $2
      `, [userResult.rows[0].id, department.id]);

      await client.query('COMMIT');
      transactionStarted = false;

      req.flash(
        'success',
        `Department Head account created and assigned to ${department.name}. Username: ${username}. Temporary password: ${defaultPassword}`
      );

      return res.redirect('/sis/dean/department-heads');

    } catch (err) {
      if (transactionStarted) {
        await client.query('ROLLBACK');
      }

      console.error('Create Department Head Error:', err);
      req.flash('error', 'Unable to create Department Head: ' + err.message);
      return res.redirect('/sis/dean/department-heads');

    } finally {
      client.release();
    }
  }
);


// ============================================
// DEAN: EDIT DEPARTMENT HEAD ACCOUNT DETAILS
// ============================================

app.post(
  '/sis/dean/department-heads/:headId/edit',
  requireRole('dean'),
  async (req, res) => {
    try {
      const headId = Number(req.params.headId);
      const fullName = String(req.body.full_name || '').trim();
      const username = String(req.body.username || '').trim();
      const email = String(req.body.email || '').trim().toLowerCase();

      if (!Number.isInteger(headId) || headId <= 0) {
        throw new Error('Invalid Department Head account.');
      }

      if (!fullName || !username || username.length < 3 || !email) {
        throw new Error('Enter a full name, username of at least 3 characters, and email address.');
      }

      // Only edit an account currently heading a department in this Dean's faculty.
      const headResult = await pool.query(`
        SELECT u.id
        FROM users u
        JOIN departments d ON d.head_id = u.id
        JOIN faculties f ON f.id = d.faculty_id
        WHERE u.id = $1
          AND u.role = 'department_head'
          AND f.dean_id = $2
        LIMIT 1
      `, [headId, req.session.user.id]);

      if (!headResult.rows.length) {
        throw new Error('Department Head account not found in your faculty.');
      }

      const duplicateResult = await pool.query(`
        SELECT id
        FROM users
        WHERE (LOWER(username) = LOWER($1)
            OR LOWER(email) = LOWER($2))
          AND id <> $3
        LIMIT 1
      `, [username, email, headId]);

      if (duplicateResult.rows.length) {
        throw new Error('Another account already uses that username or email.');
      }

      await pool.query(`
        UPDATE users
        SET full_name = $1,
            username = $2,
            email = $3
        WHERE id = $4
      `, [fullName, username, email, headId]);

      req.flash('success', 'Department Head account details updated successfully.');
      return res.redirect('/sis/dean/department-heads');

    } catch (err) {
      console.error('Edit Department Head Error:', err);
      req.flash('error', 'Unable to edit Department Head: ' + err.message);
      return res.redirect('/sis/dean/department-heads');
    }
  }
);

// Assign, Replace, or Remove a Department Head
app.post(
  '/sis/dean/departments/:deptId/assign-head',
  requireRole('dean'),
  async (req, res) => {

    const client = await pool.connect();

    try {
      const departmentId = Number(req.params.deptId);
      const newHeadId = req.body.head_id
        ? Number(req.body.head_id)
        : null;

      if (!Number.isInteger(departmentId) || departmentId <= 0) {
        throw new Error('Invalid department.');
      }

      await client.query('BEGIN');

      // Lock the department and verify that it belongs to this Dean's faculty.
      const departmentRes = await client.query(`
        SELECT d.id, d.head_id
        FROM departments d
        JOIN faculties f ON f.id = d.faculty_id
        WHERE d.id = $1
        AND f.dean_id = $2
        FOR UPDATE OF d
      `, [departmentId, req.session.user.id]);

      if (departmentRes.rows.length === 0) {
        throw new Error('Department not found in your faculty.');
      }

      const oldHeadId = departmentRes.rows[0].head_id;

      // Remove the current Department Head.
      if (newHeadId === null) {
        if (oldHeadId) {
          await client.query(`
            UPDATE users
            SET role = COALESCE(department_head_previous_role, 'teacher'),
                department_head_previous_role = NULL
            WHERE id = $1 AND role = 'department_head'
          `, [oldHeadId]);
        }

        await client.query(`
          UPDATE departments
          SET head_id = NULL
          WHERE id = $1
        `, [departmentId]);

        await client.query('COMMIT');

        req.flash('success', 'Department Head removed successfully.');
        return res.redirect('/sis/dean/departments');
      }

      if (!Number.isInteger(newHeadId) || newHeadId <= 0) {
        throw new Error('Invalid Department Head account.');
      }

      if (oldHeadId === newHeadId) {
        await client.query('COMMIT');
        req.flash('success', 'This person is already the Department Head.');
        return res.redirect('/sis/dean/departments');
      }

      // Verify that the selected staff member belongs to this faculty.
      const newUserRes = await client.query(`
        SELECT id, role, department_head_previous_role
        FROM users
        WHERE id = $1
        AND faculty_id = (
          SELECT faculty_id
          FROM departments
          WHERE id = $2
        )
        FOR UPDATE
      `, [newHeadId, departmentId]);

      if (newUserRes.rows.length === 0) {
        throw new Error('Selected user does not belong to your faculty.');
      }

      const newUser = newUserRes.rows[0];

      if (!['teacher', 'advisor', 'department_head'].includes(newUser.role)) {
        throw new Error('Only teachers or advisors can be appointed.');
      }

      // Prevent one person from heading multiple departments.
      const existingAssignment = await client.query(`
        SELECT id, name
        FROM departments
        WHERE head_id = $1
        AND id <> $2
        LIMIT 1
      `, [newHeadId, departmentId]);

      if (existingAssignment.rows.length > 0) {
        throw new Error(
          `This user already heads ${existingAssignment.rows[0].name}.`
        );
      }

      // Restore the previous Department Head's original role.
      if (oldHeadId) {
        await client.query(`
          UPDATE users
          SET role = COALESCE(department_head_previous_role, 'teacher'),
              department_head_previous_role = NULL
          WHERE id = $1 AND role = 'department_head'
        `, [oldHeadId]);
      }

      // Save the new head's previous role and promote their account.
      await client.query(`
        UPDATE users
        SET department_head_previous_role =
              CASE
                WHEN role = 'department_head'
                THEN department_head_previous_role
                ELSE role
              END,
            role = 'department_head'
        WHERE id = $1
      `, [newHeadId]);

      // Record the appointment.
      await client.query(`
        UPDATE departments
        SET head_id = $1
        WHERE id = $2
      `, [newHeadId, departmentId]);

      await client.query('COMMIT');

      req.flash('success', 'Department Head appointed successfully.');
      res.redirect('/sis/dean/departments');

    } catch (err) {
      await client.query('ROLLBACK');

      console.error('Dean Department Head Assignment Error:', err);
      req.flash('error', err.message);
      res.redirect('/sis/dean/departments');

    } finally {
      client.release();
    }
  }
);


// ============================================================
// DEAN - FACULTY STAFF WORKSPACE
// ============================================================
app.get('/sis/dean/faculty-staff', requireRole('dean'), async (req, res) => {
  try {
    const facultyResult = await pool.query(`
      SELECT id, name, code
      FROM faculties
      WHERE dean_id = $1
      LIMIT 1
    `, [req.session.user.id]);

    if (!facultyResult.rows.length) {
      req.flash('error', 'No faculty is assigned to your Dean account.');
      return res.redirect('/sis/dean');
    }

    const faculty = facultyResult.rows[0];

    const staffResult = await pool.query(`
      SELECT
        u.id,
        u.full_name,
        u.username,
        u.email,
        u.role,
        u.department_id,
        d.name AS department_name,
        CASE
          WHEN d.head_id = u.id THEN TRUE
          ELSE FALSE
        END AS is_department_head
      FROM users u
      LEFT JOIN departments d
        ON d.id = u.department_id
       AND d.faculty_id = u.faculty_id
      WHERE u.faculty_id = $1
        AND u.role IN ('teacher', 'advisor', 'department_head')
      ORDER BY
        CASE u.role
          WHEN 'department_head' THEN 1
          WHEN 'teacher' THEN 2
          WHEN 'advisor' THEN 3
          ELSE 4
        END,
        u.full_name ASC NULLS LAST
    `, [faculty.id]);

    const departmentsResult = await pool.query(`
      SELECT id, name, code, head_id
      FROM departments
      WHERE faculty_id = $1
      ORDER BY name
    `, [faculty.id]);

    const staff = staffResult.rows;
    const departments = departmentsResult.rows;

    const stats = {
      total: staff.length,
      teachers: staff.filter(s => s.role === 'teacher').length,
      advisors: staff.filter(s => s.role === 'advisor').length,
      departmentHeads: staff.filter(
        s => s.role === 'department_head'
      ).length
    };

    res.render('dean-faculty-staff', {
      user: req.session.user,
      faculty,
      staff,
      departments,
      stats,
      success: req.flash('success'),
      error: req.flash('error')
    });

  } catch (err) {
    console.error('Dean Faculty Staff Error:', err);
    res.status(500).send('Faculty Staff Error: ' + err.message);
  }
});


// ============================================

// --- DEPARTMENT MANAGEMENT & GOVERNANCE ---
async function ensureHodManagementTasksTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS hod_department_tasks (
      id BIGSERIAL PRIMARY KEY,
      department_id TEXT NOT NULL,
      title VARCHAR(200) NOT NULL,
      description TEXT,
      assigned_to VARCHAR(200),
      due_date DATE,
      status VARCHAR(30) NOT NULL DEFAULT 'pending',
      created_by TEXT NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
}

function hodDepartmentContext(req) {
  const u = req.session.user || {};
  return {
    departmentId: u.department_id || u.departmentId,
    departmentName: u.department_name || u.departmentName || 'Assigned Department',
    userId: u.id || u.user_id || u.userId
  };
}

app.get('/sis/department-head/management', requireRole('department_head'), async (req, res) => {
  try {
    await ensureHodManagementTasksTable();

    const context = hodDepartmentContext(req);
    if (!context.departmentId || !context.userId) {
      return res.status(403).send('Your department assignment is not available in your session. Please sign in again or contact the administrator.');
    }

    const tasks = await pool.query(
      `SELECT id, title, description, assigned_to, due_date, status, created_at
       FROM hod_department_tasks
       WHERE department_id = $1
       ORDER BY created_at DESC`,
      [String(context.departmentId)]
    );

    res.render('department-management-governance', {
      departmentName: context.departmentName,
      tasks: tasks.rows,
      user: req.session.user
    });
  } catch (error) {
    console.error('Department management page error:', error);
    res.status(500).send('Unable to load Department Management & Governance.');
  }
});

app.post('/sis/department-head/management/tasks', requireRole('department_head'), async (req, res) => {
  try {
    await ensureHodManagementTasksTable();

    const context = hodDepartmentContext(req);
    if (!context.departmentId || !context.userId) {
      return res.status(403).send('Your department assignment is not available. Please sign in again.');
    }

    const title = String(req.body.title || '').trim();
    const description = String(req.body.description || '').trim();
    const assignedTo = String(req.body.assigned_to || '').trim();
    const dueDate = String(req.body.due_date || '').trim();

    if (!title || title.length > 200) {
      return res.status(400).send('A task title is required and must be no more than 200 characters.');
    }

    const validDate = /^\d{4}-\d{2}-\d{2}$/.test(dueDate) ? dueDate : null;

    await pool.query(
      `INSERT INTO hod_department_tasks
       (department_id, title, description, assigned_to, due_date, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        String(context.departmentId),
        title,
        description || null,
        assignedTo || null,
        validDate,
        String(context.userId)
      ]
    );

    return res.redirect('/sis/department-head/management');
  } catch (error) {
    console.error('Department task creation error:', error);
    res.status(500).send('Unable to save the departmental task.');
  }
});


// ===== DEPARTMENT MANAGEMENT: FUNCTIONAL MODULES =====
const HOD_GOV_MODULES = {
  tasks:       { title: 'Tasks & Actions', icon: 'fa-list-check', action: 'Create departmental task' },
  decisions:   { title: 'Decisions & Approvals', icon: 'fa-stamp', action: 'Record a decision or approval' },
  staff:       { title: 'Staff Responsibilities', icon: 'fa-users-gear', action: 'Assign a staff responsibility' },
  academic:    { title: 'Academic Coordination', icon: 'fa-graduation-cap', action: 'Record an academic coordination matter' },
  meetings:    { title: 'Meetings & Committees', icon: 'fa-people-group', action: 'Schedule a meeting or record a resolution' },
  reports:     { title: 'Reports & Recommendations', icon: 'fa-file-signature', action: 'Create a report or recommendation' },
  directives:  { title: 'Directives & Communication', icon: 'fa-bullhorn', action: 'Issue a directive or communication' },
  compliance:  { title: 'Compliance & Accountability', icon: 'fa-shield-halved', action: 'Record a compliance matter' },
  escalations: { title: 'Dean Escalations', icon: 'fa-arrow-up-right-dots', action: 'Submit a matter for Dean review' }
};

async function ensureHodGovernanceTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS hod_governance_records (
      id BIGSERIAL PRIMARY KEY,
      department_id TEXT NOT NULL,
      module VARCHAR(30) NOT NULL,
      title VARCHAR(200) NOT NULL,
      details TEXT,
      responsible_person VARCHAR(200),
      due_date DATE,
      status VARCHAR(30) NOT NULL DEFAULT 'open',
      created_by TEXT NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
}

function hodGovernanceContext(req) {
  const u = req.session.user || {};
  return {
    departmentId: u.department_id || u.departmentId,
    departmentName: u.department_name || u.departmentName || 'Assigned Department',
    userId: u.id || u.user_id || u.userId
  };
}

// Dedicated Student Affairs workspace — register before the legacy :module route.
app.use(
  '/sis/department-head/management',
  require('./routes/hod-student-affairs')({ pool, requireRole })
);

app.get('/sis/department-head/management/:module', requireRole('department_head'), async (req, res) => {
  try {
    const moduleKey = req.params.module;
    const moduleInfo = HOD_GOV_MODULES[moduleKey];
    if (!moduleInfo) return res.status(404).send('Management module not found.');

    const ctx = hodGovernanceContext(req);
    if (!ctx.departmentId || !ctx.userId) {
      return res.status(403).send('Your department assignment is unavailable. Please sign in again or contact the administrator.');
    }

    await ensureHodGovernanceTable();

    const result = await pool.query(
      `SELECT id, title, details, responsible_person, due_date, status, created_at
       FROM hod_governance_records
       WHERE department_id = $1 AND module = $2
       ORDER BY created_at DESC`,
      [String(ctx.departmentId), moduleKey]
    );

    res.render('department-management-module', {
      departmentName: ctx.departmentName,
      moduleKey,
      moduleInfo,
      records: result.rows
    });
  } catch (error) {
    console.error('HOD governance module load error:', error);
    res.status(500).send('Unable to load this management workspace.');
  }
});

app.post('/sis/department-head/management/:module/items', requireRole('department_head'), async (req, res) => {
  try {
    const moduleKey = req.params.module;
    if (!HOD_GOV_MODULES[moduleKey]) return res.status(404).send('Management module not found.');

    const ctx = hodGovernanceContext(req);
    if (!ctx.departmentId || !ctx.userId) {
      return res.status(403).send('Your department assignment is unavailable. Please sign in again.');
    }

    const title = String(req.body.title || '').trim();
    const details = String(req.body.details || '').trim();
    const responsible = String(req.body.responsible_person || '').trim();
    const rawDate = String(req.body.due_date || '').trim();
    const dueDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : null;

    if (!title || title.length > 200) {
      return res.status(400).send('A title is required (maximum 200 characters).');
    }

    await ensureHodGovernanceTable();
    await pool.query(
      `INSERT INTO hod_governance_records
       (department_id, module, title, details, responsible_person, due_date, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [String(ctx.departmentId), moduleKey, title, details || null,
       responsible || null, dueDate, String(ctx.userId)]
    );

    res.redirect(`/sis/department-head/management/${moduleKey}`);
  } catch (error) {
    console.error('HOD governance record creation error:', error);
    res.status(500).send('Unable to save this record.');
  }
});

app.post('/sis/department-head/management/:module/items/:id/status', requireRole('department_head'), async (req, res) => {
  try {
    const moduleKey = req.params.module;
    const ctx = hodGovernanceContext(req);
    const allowed = ['open', 'in_progress', 'pending_review', 'completed', 'rejected'];

    if (!HOD_GOV_MODULES[moduleKey]) return res.status(404).send('Management module not found.');
    if (!ctx.departmentId) return res.status(403).send('Department assignment unavailable.');

    const status = String(req.body.status || '');
    if (!allowed.includes(status)) return res.status(400).send('Invalid status.');

    await ensureHodGovernanceTable();
    const updated = await pool.query(
      `UPDATE hod_governance_records
       SET status = $1, updated_at = CURRENT_TIMESTAMP
       WHERE id = $2 AND department_id = $3 AND module = $4
       RETURNING id`,
      [status, req.params.id, String(ctx.departmentId), moduleKey]
    );

    if (!updated.rowCount) return res.status(404).send('Record not found in your department.');
    res.redirect(`/sis/department-head/management/${moduleKey}`);
  } catch (error) {
    console.error('HOD governance status update error:', error);
    res.status(500).send('Unable to update this record.');
  }
});

// --- DEPARTMENT HEAD PORTAL ---
// ============================================
app.get('/sis/department-head', requireRole('department_head'), async (req, res) => {
  try {
    // Find the department assigned to the logged-in user.
    const departmentRes = await pool.query(`
      SELECT
        d.id,
        d.name,
        d.code,
        f.name AS faculty_name
      FROM departments d
      JOIN faculties f ON f.id = d.faculty_id
      WHERE d.head_id = $1
      LIMIT 1
    `, [req.session.user.id]);

    if (departmentRes.rows.length === 0) {
      return res.status(403).send(
        'Access denied: You are not assigned as a Department Head.'
      );
    }

    const department = departmentRes.rows[0];

    // Department statistics.
    const statsRes = await pool.query(`
      SELECT
        (SELECT COUNT(*) FROM users
         WHERE department_id = $1 AND role = 'student') AS student_count,

        (SELECT COUNT(*) FROM users
         WHERE department_id = $1
         AND role IN ('teacher', 'advisor')) AS staff_count,

        (SELECT COUNT(*) FROM users
         WHERE department_id = $1 AND role = 'teacher') AS teacher_count,

        (SELECT COUNT(*) FROM users
         WHERE department_id = $1 AND role = 'advisor') AS advisor_count
    `, [department.id]);

    // Department students.
    const studentsRes = await pool.query(`
      SELECT id, full_name, username
      FROM users
      WHERE department_id = $1 AND role = 'student'
      ORDER BY full_name
      LIMIT 10
    `, [department.id]);

    // Department teaching and advising staff.
    const staffRes = await pool.query(`
      SELECT id, full_name, username, role
      FROM users
      WHERE department_id = $1
      AND role IN ('teacher', 'advisor')
      ORDER BY full_name
    `, [department.id]);

    // Recent academic activity within this department.
    const activityRes = await pool.query(`
      SELECT
        g.letter_grade,
        c.code,
        c.title,
        u.full_name AS student_name,
        g.created_at
      FROM grades g
      JOIN course_sections s ON s.id = g.section_id
      JOIN courses c ON c.id = s.course_id
      JOIN users u ON u.id = g.student_id
      WHERE u.department_id = $1
      AND g.letter_grade IS NOT NULL
      ORDER BY g.created_at DESC
      LIMIT 10
    `, [department.id]);

    res.render('department-head-dashboard', {
      user: req.session.user,
      department: department,
      stats: statsRes.rows[0],
      students: studentsRes.rows,
      staff: staffRes.rows,
      activity: activityRes.rows
    });

  } catch (err) {
    console.error('Department Head Dashboard Error:', err);
    res.status(500).send('Department Head Dashboard Error: ' + err.message);
  }
});


// ============================================
// --- FACULTY ROUTES ---
// ============================================


// ============================================
// --- FACULTY ROUTES ---
// ============================================
app.get('/sis/faculty', requireRole('teacher', 'advisor'), async (req, res) => {
  try {
    const globalAnnCount = await pool.query(`
      SELECT COUNT(*) FROM global_announcements WHERE created_at > NOW() - INTERVAL '7 days'
    `);
    const coursesRes = await pool.query(`SELECT s.id as section_id, c.code, c.title, s.group_name, s.day_of_week, s.start_time, (SELECT COUNT(*) FROM enrollments e WHERE e.section_id = s.id) as student_count FROM course_sections s JOIN courses c ON c.id = s.course_id WHERE s.teacher_id = $1`, [req.session.user.id]);

    const targetedRes = await pool.query(`
      SELECT * FROM targeted_announcements 
      WHERE target_role IN ('teacher', 'advisor', 'all') 
      ORDER BY created_at DESC LIMIT 5
    `);

    res.render('faculty-dashboard', { 
      user: req.session.user, 
      greeting: getGreeting(), 
      courses: coursesRes.rows,
      globalAnnouncementCount: parseInt(globalAnnCount.rows[0].count) || 0,
      targetedMessages: targetedRes.rows
    });
  } catch (err) { res.status(500).send("Error: " + err.message); }
});

// ============================================

// ============================================

// ============================================
// --- FACULTY: COURSE ANNOUNCEMENTS ---
// ============================================

app.get('/sis/faculty/announcements', requireRole('teacher', 'advisor'), async (req, res) => {
  try {
    const announcementsRes = await pool.query(`
      SELECT
        ca.id,
        ca.title,
        ca.message,
        ca.created_at,
        c.code,
        c.title AS course_title,
        s.group_name
      FROM course_announcements ca
      JOIN course_sections s ON s.id = ca.section_id
      JOIN courses c ON c.id = s.course_id
      WHERE ca.teacher_id = $1
        AND s.teacher_id = $1
      ORDER BY ca.created_at DESC, ca.id DESC
    `, [req.session.user.id]);

    res.render('faculty-announcements', {
      user: req.session.user,
      announcements: announcementsRes.rows
    });
  } catch (err) {
    console.error('Faculty Announcements Error:', err);
    res.status(500).send('Unable to load announcements.');
  }
});

app.get('/sis/faculty/announcements/new', requireRole('teacher', 'advisor'), async (req, res) => {
  try {
    const coursesRes = await pool.query(`
      SELECT
        s.id AS section_id,
        c.code,
        c.title,
        s.group_name
      FROM course_sections s
      JOIN courses c ON c.id = s.course_id
      WHERE s.teacher_id = $1
      ORDER BY c.code, s.group_name
    `, [req.session.user.id]);

    res.render('faculty-announcement-new', {
      user: req.session.user,
      courses: coursesRes.rows
    });
  } catch (err) {
    console.error('New Announcement Form Error:', err);
    res.status(500).send('Unable to load the announcement form.');
  }
});

app.post('/sis/faculty/announcements/new', requireRole('teacher', 'advisor'), async (req, res) => {
  try {
    const sectionId = Number(req.body.section_id);
    const title = String(req.body.title || '').trim();
    const message = String(req.body.message || '').trim();

    if (!Number.isSafeInteger(sectionId) || sectionId <= 0 ||
        !title || title.length > 150 ||
        !message || message.length > 10000) {
      req.flash('error', 'Please provide a valid course, title and message. Title limit: 150 characters; message limit: 10,000 characters.');
      return res.redirect('/sis/faculty/announcements');
    }

    const result = await pool.query(`
      INSERT INTO course_announcements
        (teacher_id, section_id, title, message)
      SELECT $1, s.id, $2, $3
      FROM course_sections s
      WHERE s.id = $4
        AND s.teacher_id = $1
      RETURNING id
    `, [req.session.user.id, title, message, sectionId]);

    if (result.rowCount === 0) {
      req.flash('error', 'The selected course section is not assigned to your account.');
      return res.redirect('/sis/faculty/announcements');
    }

    req.flash('success', 'Announcement published successfully.');
    return res.redirect('/sis/faculty/announcements');
  } catch (err) {
    console.error('Publish Announcement Error:', err);
    req.flash('error', 'Unable to publish the announcement. Please try again.');
    return res.redirect('/sis/faculty/announcements');
  }
});

// TEACHER: ATTENDANCE COURSE SELECTION PAGE
// ============================================
app.get('/sis/faculty/attendance', requireRole('teacher', 'advisor'), async (req, res) => {
  try {
    const coursesRes = await pool.query(
      `SELECT
         s.id AS section_id,
         c.code,
         c.title,
         s.group_name,
         s.day_of_week,
         s.start_time,
         (SELECT COUNT(*)
          FROM enrollments e
          WHERE e.section_id = s.id
            AND COALESCE(e.status, '') <> 'withdrawn') AS student_count
       FROM course_sections s
       JOIN courses c ON c.id = s.course_id
       WHERE s.teacher_id = $1
       ORDER BY c.code, s.group_name`,
      [req.session.user.id]
    );

    return res.render('faculty-attendance', {
      user: req.session.user,
      courses: coursesRes.rows,
      section: null,
      students: [],
      today: new Date().toISOString().slice(0, 10),
      hours: [1, 2, 3, 4]
    });
  } catch (err) {
    console.error('Teacher attendance course selection error:', err);
    return res.status(500).send('Unable to load your attendance courses.');
  }
});


// ============================================
// LUXMIND HOURLY ATTENDANCE
// ============================================

const QRCode = require('qrcode');


function attendanceTokenHash(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

// TEACHER: ATTENDANCE ROSTER + SHORT-LIVED QR SESSIONS
app.get(
  '/sis/faculty/attendance/:section_id',
  requireRole('teacher', 'advisor'),
  async (req, res) => {
    try {
      const sectionId = Number(req.params.section_id);
      if (!Number.isInteger(sectionId) || sectionId <= 0) {
        return res.status(400).send('Invalid section.');
      }

      const coursesRes = await pool.query(
        `SELECT s.id AS section_id, c.code, c.title, s.group_name,
                s.day_of_week, s.start_time
         FROM course_sections s
         JOIN courses c ON c.id = s.course_id
         WHERE s.teacher_id = $1
         ORDER BY c.code, s.group_name`,
        [req.session.user.id]
      );

      const sectionRes = await pool.query(
        `SELECT s.id, c.code, c.title, s.group_name
         FROM course_sections s
         JOIN courses c ON c.id = s.course_id
         WHERE s.id = $1 AND s.teacher_id = $2`,
        [sectionId, req.session.user.id]
      );

      if (!sectionRes.rows.length) {
        return res.redirect('/sis/faculty/attendance');
      }

      const dateRes = await pool.query(
        `SELECT CURRENT_DATE::text AS today`
      );
      const today = dateRes.rows[0].today;

      const studentsRes = await pool.query(
        `SELECT
           u.id AS user_id,
           u.full_name,
           u.username,
           COALESCE(u.profile_picture_url, u.avatar_path) AS profile_photo,
           COALESCE((
             SELECT jsonb_object_agg(h.hour_number::text, h.status)
             FROM sis_hourly_attendance h
             WHERE h.section_id = e.section_id
               AND h.student_id = u.id
               AND h.attendance_date = CURRENT_DATE
           ), '{}'::jsonb) AS attendance_by_hour
         FROM enrollments e
         JOIN users u ON u.id = e.user_id
         WHERE e.section_id = $1
           AND LOWER(COALESCE(e.status, 'enrolled')) = 'enrolled'
         ORDER BY u.full_name ASC`,
        [sectionId]
      );

      // Each QR session has its own random token and expires after five minutes.
      const publicBaseUrl = (
        process.env.PUBLIC_APP_URL || 'https://74.152.51.127'
      ).replace(/\/+$/, '');

      const qrCodes = {};
      const qrExpirySeconds = 100;

      for (const hour of [1, 2, 3, 4]) {
        const token = crypto.randomBytes(32).toString('hex');
        const tokenHash = attendanceTokenHash(token);

        await pool.query(
          `INSERT INTO sis_attendance_qr_sessions
             (token_hash, section_id, attendance_date, hour_number,
              expires_at, created_by)
           VALUES ($1, $2, CURRENT_DATE, $3,
                   NOW() + INTERVAL '100 seconds', $4)`,
          [tokenHash, sectionId, hour, req.session.user.id]
        );

        const scanUrl = `${publicBaseUrl}/sis/my/attendance/scan?token=${token}`;
        qrCodes[hour] = await QRCode.toDataURL(scanUrl, {
          width: 250,
          margin: 2,
          errorCorrectionLevel: 'M'
        });
      }

      return res.render('faculty-attendance', {
        user: req.session.user,
        courses: coursesRes.rows,
        section: sectionRes.rows[0],
        students: studentsRes.rows,
        today,
        hours: [1, 2, 3, 4],
        qrCodes,
        qrExpirySeconds
      });
    } catch (err) {
      console.error('Teacher hourly attendance roster error:', err);
      return res.status(500).send('Unable to load attendance roster.');
    }
  }
);

// TEACHER: SAVE MANUAL HOURLY ATTENDANCE
app.post(
  '/sis/faculty/attendance/:section_id',
  requireRole('teacher', 'advisor'),
  async (req, res) => {
    const sectionId = Number(req.params.section_id);
    const client = await pool.connect();

    try {
      if (!Number.isInteger(sectionId) || sectionId <= 0) {
        return res.status(400).send('Invalid section.');
      }

      await client.query('BEGIN');

      const owned = await client.query(
        `SELECT id FROM course_sections
         WHERE id = $1 AND teacher_id = $2
         FOR UPDATE`,
        [sectionId, req.session.user.id]
      );

      if (!owned.rows.length) {
        throw new Error('You are not authorized to manage this section.');
      }

      const allowedStatuses = ['Present', 'Absent'];

      for (const [key, value] of Object.entries(req.body || {})) {
        const match = key.match(/^status_(\d+)_(\d+)$/);
        if (!match) continue;

        const studentId = Number(match[1]);
        const hour = Number(match[2]);
        const status = String(value);

        if (
          !Number.isInteger(studentId) || studentId <= 0 ||
          ![1, 2, 3, 4].includes(hour) ||
          !allowedStatuses.includes(status)
        ) {
          throw new Error('Invalid hourly attendance entry.');
        }

        const enrolled = await client.query(
          `SELECT 1 FROM enrollments
           WHERE user_id = $1 AND section_id = $2
             AND LOWER(COALESCE(status, 'enrolled')) = 'enrolled'
           LIMIT 1`,
          [studentId, sectionId]
        );

        if (!enrolled.rows.length) continue;

        await client.query(
          `INSERT INTO sis_hourly_attendance
             (section_id, student_id, attendance_date, hour_number,
              status, method, marked_by)
           VALUES ($1, $2, CURRENT_DATE, $3, $4, 'manual', $5)
           ON CONFLICT (section_id, student_id, attendance_date, hour_number)
           DO UPDATE SET
             status = EXCLUDED.status,
             method = 'manual',
             marked_by = EXCLUDED.marked_by,
             updated_at = NOW()`,
          [sectionId, studentId, hour, status, req.session.user.id]
        );
      }

      await client.query('COMMIT');
      return res.redirect('/sis/faculty/attendance/' + sectionId);
    } catch (err) {
      await client.query('ROLLBACK');
      console.error('Teacher hourly attendance save error:', err);
      return res.status(400).send(
        err.message || 'Unable to save attendance.'
      );
    } finally {
      client.release();
    }
  }
);


// TEACHER: RENEW ONE HOURLY QR SESSION
app.post(
  '/sis/faculty/attendance/:section_id/qr/:hour',
  requireRole('teacher', 'advisor'),
  async (req, res) => {
    try {
      const sectionId = Number(req.params.section_id);
      const hour = Number(req.params.hour);

      if (
        !Number.isInteger(sectionId) || sectionId <= 0 ||
        ![1, 2, 3, 4].includes(hour)
      ) {
        return res.status(400).json({ error: 'Invalid section or hour.' });
      }

      const owned = await pool.query(
        `SELECT 1 FROM course_sections
         WHERE id = $1 AND teacher_id = $2`,
        [sectionId, req.session.user.id]
      );

      if (!owned.rows.length) {
        return res.status(403).json({ error: 'Not authorized.' });
      }

      const token = crypto.randomBytes(32).toString('hex');
      const tokenHash = attendanceTokenHash(token);

      await pool.query(
        `INSERT INTO sis_attendance_qr_sessions
           (token_hash, section_id, attendance_date, hour_number,
            expires_at, created_by)
         VALUES ($1, $2, CURRENT_DATE, $3,
                 NOW() + INTERVAL '100 seconds', $4)`,
        [tokenHash, sectionId, hour, req.session.user.id]
      );

      const baseUrl = (
        process.env.PUBLIC_APP_URL || 'https://74.152.51.127'
      ).replace(/\/+$/, '');

      const qrCode = await QRCode.toDataURL(
        `${baseUrl}/sis/my/attendance/scan?token=${token}`,
        { width: 250, margin: 2, errorCorrectionLevel: 'M' }
      );

      return res.json({ qrCode, expiresInSeconds: 100 });
    } catch (err) {
      console.error('QR session renewal error:', err);
      return res.status(500).json({ error: 'Unable to renew QR session.' });
    }
  }
);

// TEACHER: LIVE ATTENDANCE STATUS
app.get(
  '/sis/faculty/attendance/:section_id/status',
  requireRole('teacher', 'advisor'),
  async (req, res) => {
    try {
      const sectionId = Number(req.params.section_id);
      const owned = await pool.query(
        `SELECT 1 FROM course_sections
         WHERE id = $1 AND teacher_id = $2`,
        [sectionId, req.session.user.id]
      );
      if (!owned.rows.length) {
        return res.status(403).json({ error: 'Not authorized.' });
      }

      const result = await pool.query(
        `SELECT student_id, hour_number, status
         FROM sis_hourly_attendance
         WHERE section_id = $1 AND attendance_date = CURRENT_DATE`,
        [sectionId]
      );

      const attendance = {};
      for (const row of result.rows) {
        attendance[`${row.student_id}_${row.hour_number}`] = row.status;
      }
      return res.json({ attendance });
    } catch (err) {
      console.error('Hourly attendance polling error:', err);
      return res.status(500).json({ error: 'Unable to load attendance.' });
    }
  }
);

// STUDENT: SHOW QR ATTENDANCE CONFIRMATION
app.get(
  '/sis/my/attendance/scan',
  requireRole('student'),
  async (req, res) => {
    try {
      const token = String(req.query.token || '');
      if (!/^[a-f0-9]{64}$/i.test(token)) {
        return res.status(400).send('Invalid attendance QR code.');
      }

      const result = await pool.query(
        `SELECT q.section_id, q.attendance_date, q.hour_number,
                q.expires_at, c.code, c.title, s.group_name
         FROM sis_attendance_qr_sessions q
         JOIN course_sections s ON s.id = q.section_id
         JOIN courses c ON c.id = s.course_id
         JOIN enrollments e ON e.section_id = q.section_id
                           AND e.user_id = $2
         WHERE q.token_hash = $1
           AND q.expires_at > NOW()
           AND q.revoked_at IS NULL
           AND q.attendance_date = CURRENT_DATE
           AND LOWER(COALESCE(e.status, 'enrolled')) = 'enrolled'
         LIMIT 1`,
        [attendanceTokenHash(token), req.session.user.id]
      );

      if (!result.rows.length) {
        return res.status(410).send(
          'This QR session is expired or is not valid for your account.'
        );
      }

      return res.render('student-attendance-scan', {
        user: req.session.user,
        attendanceSession: result.rows[0],
        token
      });
    } catch (err) {
      console.error('Student attendance QR validation error:', err);
      return res.status(500).send('Unable to validate attendance QR.');
    }
  }
);

// STUDENT: CONFIRM QR ATTENDANCE
app.post(
  '/sis/my/attendance/scan/confirm',
  requireRole('student'),
  async (req, res) => {
    try {
      const token = String(req.body.token || '');
      if (!/^[a-f0-9]{64}$/i.test(token)) {
        return res.status(400).send('Invalid attendance QR code.');
      }

      const result = await pool.query(
        `INSERT INTO sis_hourly_attendance
           (section_id, student_id, attendance_date, hour_number,
            status, method, marked_by)
         SELECT q.section_id, $2, q.attendance_date, q.hour_number,
                'Present', 'qr', NULL
         FROM sis_attendance_qr_sessions q
         JOIN enrollments e ON e.section_id = q.section_id
                           AND e.user_id = $2
         WHERE q.token_hash = $1
           AND q.expires_at > NOW()
           AND q.revoked_at IS NULL
           AND q.attendance_date = CURRENT_DATE
           AND LOWER(COALESCE(e.status, 'enrolled')) = 'enrolled'
         ON CONFLICT (section_id, student_id, attendance_date, hour_number)
         DO NOTHING
         RETURNING id`,
        [attendanceTokenHash(token), req.session.user.id]
      );

      if (!result.rows.length) {
        return res.status(409).send(
          'Attendance was already recorded, or this QR session is no longer valid.'
        );
      }

      return res.send(
        '<!doctype html><html lang="en"><meta charset="utf-8">' +
        '<meta name="viewport" content="width=device-width,initial-scale=1">' +
        '<title>Attendance confirmed</title><body style="font-family:Arial,sans-serif;' +
        'max-width:520px;margin:60px auto;padding:24px;text-align:center">' +
        '<h2>Attendance confirmed</h2><p>Your attendance has been recorded successfully.</p>' +
        '<a href="/sis/">Return to LuxMind SIS</a></body></html>'
      );
    } catch (err) {
      console.error('Student attendance QR confirmation error:', err);
      return res.status(500).send('Unable to record attendance.');
    }
  }
);

// ============================================
// END LUXMIND HOURLY ATTENDANCE
// ============================================

app.get('/sis/faculty/grades', requireRole('teacher', 'advisor'), async (req, res) => {
  try {
    const coursesRes = await pool.query(`SELECT s.id as section_id, c.code, c.title, s.group_name FROM course_sections s JOIN courses c ON c.id = s.course_id WHERE s.teacher_id = $1`, [req.session.user.id]);
    res.render('faculty-grades', { user: req.session.user, courses: coursesRes.rows });
  } catch (err) { res.status(500).send("Error: " + err.message); }
});


app.get('/sis/faculty/grades/:section_id', requireRole('teacher', 'advisor'), async (req, res) => {
  try {
    const sectionRes = await pool.query(`
      SELECT s.id, c.code, c.title, s.group_name
      FROM course_sections s
      JOIN courses c ON c.id = s.course_id
      WHERE s.id = $1
        AND s.teacher_id = $2
    `, [req.params.section_id, req.session.user.id]);

    if (sectionRes.rows.length === 0) {
      return res.redirect('/sis/faculty/grades');
    }

    const studentsRes = await pool.query(`
      SELECT
        u.id AS user_id,
        u.full_name,
        u.username,
        g.midterm_grade,
        g.final_grade,
        g.letter_grade,
        g.gpa_points,
        g.is_published
      FROM enrollments e
      JOIN users u ON u.id = e.user_id
      LEFT JOIN grades g
        ON g.student_id = u.id
       AND g.section_id = $1
      WHERE e.section_id = $1
        AND COALESCE(e.status, '') <> 'withdrawn'
      ORDER BY u.full_name
    `, [req.params.section_id]);

    res.render('faculty-grades-entry', {
      user: req.session.user,
      section: sectionRes.rows[0],
      students: studentsRes.rows
    });

  } catch (err) {
    console.error('Teacher grade roster error:', err);
    res.status(500).send('Unable to load grade roster.');
  }
});


app.post('/sis/faculty/grades/:section_id', requireRole('teacher', 'advisor'), async (req, res) => {
  const sectionId = Number(req.params.section_id);

  if (!Number.isInteger(sectionId) || sectionId <= 0) {
    return res.status(400).send('Invalid section.');
  }

  try {
    const secInfoRes = await pool.query(`
      SELECT midterm_weight, final_weight, weights_locked
      FROM course_sections
      WHERE id = $1
        AND teacher_id = $2
    `, [sectionId, req.session.user.id]);

    if (secInfoRes.rows.length === 0) {
      return res.redirect('/sis/faculty/grades');
    }

    const secInfo = secInfoRes.rows[0];
    const mw = Number(secInfo.midterm_weight) || 50;
    const fw = Number(secInfo.final_weight) || 50;

    let gradesSaved = 0;

    for (const key in req.body) {
      if (!key.startsWith('midterm_')) continue;

      const studentId = Number(key.substring('midterm_'.length));

      if (!Number.isInteger(studentId) || studentId <= 0) {
        continue;
      }

      // Only actively enrolled students can receive grade updates.
      const activeStudent = await pool.query(`
        SELECT id
        FROM enrollments
        WHERE user_id = $1
          AND section_id = $2
          AND COALESCE(status, '') <> 'withdrawn'
        LIMIT 1
      `, [studentId, sectionId]);

      if (activeStudent.rows.length === 0) {
        continue;
      }

      const midterm = Number(req.body[key]) || 0;
      const final = Number(req.body['final_' + studentId]) || 0;

      const total = (midterm * mw / 100) + (final * fw / 100);

      let letter = 'F';
      let gpa = 0.0;

      if (total >= 97) { letter = 'A+'; gpa = 4.0; }
      else if (total >= 93) { letter = 'A'; gpa = 4.0; }
      else if (total >= 90) { letter = 'A-'; gpa = 3.7; }
      else if (total >= 87) { letter = 'B+'; gpa = 3.3; }
      else if (total >= 83) { letter = 'B'; gpa = 3.0; }
      else if (total >= 80) { letter = 'B-'; gpa = 2.7; }
      else if (total >= 77) { letter = 'C+'; gpa = 2.3; }
      else if (total >= 73) { letter = 'C'; gpa = 2.0; }
      else if (total >= 70) { letter = 'C-'; gpa = 1.7; }
      else if (total >= 67) { letter = 'D+'; gpa = 1.3; }
      else if (total >= 63) { letter = 'D'; gpa = 1.0; }
      else if (total >= 60) { letter = 'D-'; gpa = 0.7; }
      else { letter = 'F'; gpa = 0.0; }

      await pool.query(`
        INSERT INTO grades (
          student_id,
          section_id,
          midterm_grade,
          final_grade,
          letter_grade,
          gpa_points,
          is_published
        )
        VALUES ($1, $2, $3, $4, $5, $6, false)
        ON CONFLICT (student_id, section_id) DO UPDATE
        SET midterm_grade = EXCLUDED.midterm_grade,
            final_grade = EXCLUDED.final_grade,
            letter_grade = EXCLUDED.letter_grade,
            gpa_points = EXCLUDED.gpa_points
      `, [studentId, sectionId, midterm, final, letter, gpa]);

      gradesSaved++;
    }

    let lockMsg = '';

    if (gradesSaved > 0 && !secInfo.weights_locked) {
      await pool.query(`
        UPDATE course_sections
        SET weights_locked = true,
            weights_locked_at = NOW(),
            weights_locked_by = $1
        WHERE id = $2
      `, [req.session.user.id, sectionId]);

      lockMsg = ' Weights are now locked.';
    }

    req.flash(
      'success',
      `Grades saved successfully using weights: Midterm ${mw}%, Final ${fw}%.${lockMsg}`
    );

    res.redirect('/sis/faculty/grades/' + sectionId);

  } catch (err) {
    console.error('Teacher grade saving error:', err);
    res.status(500).send('Unable to save grades: ' + err.message);
  }
});


// ============================================
// --- ADMIN ROUTES ---
// ============================================
app.get('/sis/admin', requireRole('admin'), async (req, res) => {
  try {
    const studentsCount = await pool.query(`SELECT COUNT(*) FROM users WHERE role = 'student'`);
    const teachersCount = await pool.query(`SELECT COUNT(*) FROM users WHERE role = 'teacher'`);
    const coursesCount = await pool.query(`SELECT COUNT(*) FROM courses`);
    const pendingRegs = await pool.query(`SELECT COUNT(*) FROM course_registrations WHERE status = 'pending_advisor'`);
    const pendingDocs = await pool.query(`SELECT COUNT(*) FROM document_requests WHERE status = 'pending'`);

    const facultyRes = await pool.query(`
      SELECT sp.class_level AS faculty, COUNT(*) AS count
      FROM users u
      JOIN student_profiles sp ON sp.user_id = u.id
      WHERE u.role = 'student'
      GROUP BY sp.class_level
      ORDER BY count DESC
    `);
    const facultyLabels = facultyRes.rows.map(r => r.faculty || 'General');
    const facultyData = facultyRes.rows.map(r => Number(r.count));

    const finRes = await pool.query(`
      WITH StudentBilling AS (
        SELECT u.id,
          COALESCE(fs.amount, 0) AS amount_billed,
          COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.student_id = u.id), 0) AS amount_paid
        FROM users u
        JOIN student_profiles sp ON sp.user_id = u.id
        LEFT JOIN fee_structure fs ON LOWER(fs.program) = LOWER(sp.class_level) AND fs.semester = sp.current_semester
        WHERE u.role = 'student'
      )
      SELECT SUM(amount_billed) AS total_billed, SUM(amount_paid) AS total_paid FROM StudentBilling
    `);
    const totalBilled = Number(finRes.rows[0].total_billed) || 0;
    const totalPaid = Number(finRes.rows[0].total_paid) || 0;
    const totalOutstanding = totalBilled - totalPaid;

    let targetedMessages = [];
    try {
      const targetedRes = await pool.query(`
        SELECT * FROM targeted_announcements WHERE sender_id = $1 ORDER BY created_at DESC LIMIT 5
      `, [req.session.user.id]);
      targetedMessages = targetedRes.rows;
    } catch(e) { targetedMessages = []; }

    res.render('admin-dashboard', { 
      user: req.session.user, 
      greeting: getGreeting(), 
      stats: { 
        students: studentsCount.rows[0].count, 
        teachers: teachersCount.rows[0].count, 
        courses: coursesCount.rows[0].count, 
        pendingRegs: pendingRegs.rows[0].count,
        pendingDocs: pendingDocs.rows[0].count
      },
      chartData: {
        facultyLabels,
        facultyData,
        totalPaid,
        totalOutstanding
      },
      targetedMessages
    });
  } catch (err) { res.status(500).send("Admin Error: " + err.message); }
});

app.get('/sis/admin/students', requireRole('admin'), async (req, res) => {
  try {
    const studentsRes = await pool.query(`SELECT u.id, u.full_name, u.username, u.email, sp.admission_number, sp.class_level, sp.current_semester, adv.full_name as advisor_name FROM users u LEFT JOIN student_profiles sp ON sp.user_id = u.id LEFT JOIN users adv ON adv.id = sp.advisor_id WHERE u.role = 'student' ORDER BY u.created_at DESC`);
    res.render('admin-students', { user: req.session.user, students: studentsRes.rows });
  } catch (err) { res.status(500).send("Error: " + err.message); }
});

app.get('/sis/admin/students/new', requireRole('admin'), async (req, res) => {
  try {
    const advisorsRes = await pool.query(`SELECT id, full_name FROM users WHERE role = 'advisor' ORDER BY full_name`);
    const facultiesRes = await pool.query(`SELECT id, name, code FROM faculties WHERE is_active = true ORDER BY name`);
    const departmentsRes = await pool.query(`SELECT id, name, code, faculty_id FROM departments ORDER BY name`);
    res.render('admin-student-new', { 
      user: req.session.user, 
      advisors: advisorsRes.rows,
      faculties: facultiesRes.rows,
      departments: departmentsRes.rows
    });
  } catch (err) { res.status(500).send("Error: " + err.message); }
});

app.post('/sis/admin/students/new', requireRole('admin'), async (req, res) => {
  const { full_name, username, email, class_level, advisor_id, admission_number, is_international, high_school_gpa, faculty_id, department_id } = req.body;
  const defaultPassword = 'Student2026!';
  const generatedId = admission_number || 'LUX-' + Math.floor(100000 + Math.random() * 900000);
  try {
    const userRes = await pool.query(
      `INSERT INTO users (full_name, username, email, password, role, faculty_id, department_id) 
       VALUES ($1, $2, $3, $4, 'student', $5, $6) RETURNING id`, 
      [full_name, username, email || username + '@luxmind.edu', defaultPassword, 
       faculty_id ? Number(faculty_id) : null, 
       department_id ? Number(department_id) : null]
    );
    const userId = userRes.rows[0].id;
    await pool.query(
      `INSERT INTO student_profiles (user_id, admission_number, class_level, current_semester, advisor_id, is_international, high_school_gpa) 
       VALUES ($1, $2, $3, $4, $5, $6, $7)`, 
      [userId, generatedId, class_level || 'Computer Engineering', 1, 
       advisor_id ? Number(advisor_id) : null, 
       is_international === 'true', 
       high_school_gpa ? Number(high_school_gpa) : null]
    );
    req.flash('success', `Student ${full_name} created! Password: ${defaultPassword}`);
    res.redirect('/sis/admin/students');
  } catch (err) {
    req.flash('error', 'Error creating student: ' + err.message);
    res.redirect('/sis/admin/students/new');
  }
});

app.get('/sis/admin/teachers', requireRole('admin'), async (req, res) => {
  try {
    const teachersRes = await pool.query(`SELECT id, full_name, username, email, created_at FROM users WHERE role = 'teacher' ORDER BY created_at DESC`);
    res.render('admin-teachers', { user: req.session.user, teachers: teachersRes.rows });
  } catch (err) { res.status(500).send("Error: " + err.message); }
});

app.get('/sis/admin/teachers/new', requireRole('admin'), async (req, res) => {
  try {
    const facultiesRes = await pool.query(`SELECT id, name, code FROM faculties WHERE is_active = true ORDER BY name`);
    const departmentsRes = await pool.query(`SELECT id, name, code, faculty_id FROM departments ORDER BY name`);
    res.render('admin-teacher-new', { 
      user: req.session.user,
      faculties: facultiesRes.rows,
      departments: departmentsRes.rows
    });
  } catch (err) { res.status(500).send("Error: " + err.message); }
});

app.post('/sis/admin/teachers/new', requireRole('admin'), async (req, res) => {
  const { full_name, username, email, faculty_id, department_id } = req.body;
  const defaultPassword = 'Teacher2026!';
  try {
    await pool.query(
      `INSERT INTO users (full_name, username, email, password, role, faculty_id, department_id) 
       VALUES ($1, $2, $3, $4, 'teacher', $5, $6)`, 
      [full_name, username, email || username + '@luxmind.edu', defaultPassword,
       faculty_id ? Number(faculty_id) : null,
       department_id ? Number(department_id) : null]
    );
    req.flash('success', `Teacher ${full_name} created! Password: ${defaultPassword}`);
    res.redirect('/sis/admin/teachers');
  } catch (err) {
    req.flash('error', 'Error creating teacher: ' + err.message);
    res.redirect('/sis/admin/teachers/new');
  }
});

// ============================================
// --- ADMIN: COURSE CATALOG ---
// ============================================
app.get('/sis/admin/courses', requireRole('admin'), async (req, res) => {
  try {
    const coursesRes = await pool.query(`
      SELECT c.*, f.name AS faculty_name, d.name AS department_name,
             p.code AS prereq_code 
      FROM courses c
      LEFT JOIN faculties f ON f.id = c.faculty_id
      LEFT JOIN departments d ON d.id = c.department_id
      LEFT JOIN courses p ON p.id = c.prerequisite_id
      ORDER BY c.semester_number ASC, c.code ASC
    `);
    const facultiesRes = await pool.query(`SELECT id, name, code FROM faculties WHERE is_active = true ORDER BY name`);
    const departmentsRes = await pool.query(`SELECT id, name, code, faculty_id FROM departments ORDER BY name`);
    res.render('admin-courses', { 
      user: req.session.user, 
      courses: coursesRes.rows,
      faculties: facultiesRes.rows,
      departments: departmentsRes.rows
    });
  } catch (err) { res.status(500).send("Course Catalog Error: " + err.message); }
});

app.post('/sis/admin/courses/new', requireRole('admin'), async (req, res) => {
  const { code, title, credits, semester_number, prerequisite_id, quota, faculty_id, department_id } = req.body;
  try {
    await pool.query(`
      INSERT INTO courses (code, title, credits, semester_number, prerequisite_id, quota, faculty_id, department_id) 
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    `, [
      code, 
      title, 
      Number(credits), 
      Number(semester_number), 
      prerequisite_id ? Number(prerequisite_id) : null, 
      quota ? Number(quota) : 40,
      faculty_id ? Number(faculty_id) : null,
      department_id ? Number(department_id) : null
    ]);
    req.flash('success', `Course ${code} created successfully.`);
    res.redirect('/sis/admin/courses');
  } catch (err) {
    req.flash('error', 'Error creating course: ' + err.message);
    res.redirect('/sis/admin/courses');
  }
});

// ============================================
// --- CENTRAL ADMIN: FACULTY & ACADEMIC UNITS ---
// ============================================
app.get('/sis/admin/faculties', requireRole('admin'), async (req, res) => {
  try {
    const facultiesRes = await pool.query(`
      SELECT f.*, u.full_name AS dean_name,
        (SELECT COUNT(*) FROM departments d WHERE d.faculty_id = f.id) AS dept_count,
        (SELECT COUNT(*) FROM courses c WHERE c.faculty_id = f.id) AS course_count,
        (SELECT COUNT(*) FROM users usr WHERE usr.faculty_id = f.id AND usr.role IN ('teacher','advisor')) AS staff_count,
        (SELECT COUNT(*) FROM users usr WHERE usr.faculty_id = f.id AND usr.role = 'student') AS student_count
      FROM faculties f
      LEFT JOIN users u ON u.id = f.dean_id
      ORDER BY f.name
    `);
    const deansRes = await pool.query(`SELECT id, full_name FROM users WHERE role IN ('teacher', 'advisor') ORDER BY full_name`);
    
    res.render('admin-faculties', {
      user: req.session.user,
      faculties: facultiesRes.rows,
      deans: deansRes.rows
    });
  } catch (err) { res.status(500).send("Faculty Error: " + err.message); }
});

app.post('/sis/admin/faculties/new', requireRole('admin'), async (req, res) => {
  const { name, code, dean_id, description } = req.body;
  try {
    await pool.query(`INSERT INTO faculties (name, code, dean_id, description) VALUES ($1, $2, $3, $4)`, 
      [name, code.toUpperCase(), dean_id ? Number(dean_id) : null, description || null]);
    req.flash('success', `Faculty "${name}" created successfully.`);
    res.redirect('/sis/admin/faculties');
  } catch (err) { 
    req.flash('error', 'Error: ' + err.message);
    res.redirect('/sis/admin/faculties'); 
  }
});

app.get('/sis/admin/faculties/:id', requireRole('admin'), async (req, res) => {
  try {
    const facultyRes = await pool.query(`
      SELECT f.*, u.full_name AS dean_name FROM faculties f
      LEFT JOIN users u ON u.id = f.dean_id WHERE f.id = $1
    `, [req.params.id]);
    if (facultyRes.rows.length === 0) return res.redirect('/sis/admin/faculties');
    
    const departmentsRes = await pool.query(`
      SELECT d.*, u.full_name AS head_name,
        (SELECT COUNT(*) FROM users usr WHERE usr.department_id = d.id AND usr.role = 'student') AS student_count
      FROM departments d
      LEFT JOIN users u ON u.id = d.head_id
      WHERE d.faculty_id = $1 ORDER BY d.name
    `, [req.params.id]);
    
    const teachersRes = await pool.query(`
  SELECT id, full_name
  FROM users
  WHERE role IN ('teacher', 'advisor', 'department_head')
  ORDER BY full_name
`);
    
    res.render('admin-faculty-detail', {
      user: req.session.user,
      faculty: facultyRes.rows[0],
      departments: departmentsRes.rows,
      teachers: teachersRes.rows
    });
  } catch (err) { res.status(500).send("Faculty Detail Error: " + err.message); }
});

app.post('/sis/admin/faculties/:id/assign-dean', requireRole('admin'), async (req, res) => {
  const { dean_id } = req.body;
  try {
    await pool.query(`UPDATE faculties SET dean_id = $1 WHERE id = $2`, 
      [dean_id ? Number(dean_id) : null, req.params.id]);
    req.flash('success', 'Dean assigned successfully.');
    res.redirect(`/sis/admin/faculties/${req.params.id}`);
  } catch (err) { 
    req.flash('error', 'Error: ' + err.message);
    res.redirect(`/sis/admin/faculties/${req.params.id}`);
  }
});

app.post('/sis/admin/faculties/:id/departments/new', requireRole('admin'), async (req, res) => {
  const { name, code, head_id } = req.body;
  try {
    await pool.query(`INSERT INTO departments (faculty_id, name, code, head_id) VALUES ($1, $2, $3, $4)`,
      [req.params.id, name, code || null, head_id ? Number(head_id) : null]);
    req.flash('success', `Department "${name}" created successfully.`);
    res.redirect(`/sis/admin/faculties/${req.params.id}`);
  } catch (err) { 
    req.flash('error', 'Error: ' + err.message);
    res.redirect(`/sis/admin/faculties/${req.params.id}`);
  }
});


app.post(
  '/sis/admin/faculties/:facultyId/departments/:deptId/assign-head',
  requireRole('admin'),
  async (req, res) => {
    const client = await pool.connect();

    try {
      const facultyId = Number(req.params.facultyId);
      const departmentId = Number(req.params.deptId);
      const newHeadId = req.body.head_id
        ? Number(req.body.head_id)
        : null;

      await client.query('BEGIN');

      // Confirm that this department belongs to the selected faculty.
      const departmentRes = await client.query(
        `SELECT id, head_id
         FROM departments
         WHERE id = $1 AND faculty_id = $2
         FOR UPDATE`,
        [departmentId, facultyId]
      );

      if (departmentRes.rows.length === 0) {
        throw new Error('Department not found in this faculty.');
      }

      const oldHeadId = departmentRes.rows[0].head_id;

      // If the administrator removes the Department Head.
      if (!newHeadId) {
        if (oldHeadId) {
          await client.query(
            `UPDATE users
             SET role = COALESCE(department_head_previous_role, 'teacher'),
                 department_head_previous_role = NULL
             WHERE id = $1 AND role = 'department_head'`,
            [oldHeadId]
          );
        }

        await client.query(
          `UPDATE departments
           SET head_id = NULL
           WHERE id = $1`,
          [departmentId]
        );

        await client.query('COMMIT');

        req.flash('success', 'Department Head removed successfully.');
        return res.redirect(`/sis/admin/faculties/${facultyId}`);
      }

      if (!Number.isInteger(newHeadId)) {
        throw new Error('Invalid Department Head account.');
      }

      // Do nothing if the selected person is already the head.
      if (oldHeadId === newHeadId) {
        await client.query('COMMIT');
        req.flash('success', 'This person is already the Department Head.');
        return res.redirect(`/sis/admin/faculties/${facultyId}`);
      }

      // Lock and validate the new Department Head account.
      const newUserRes = await client.query(
        `SELECT id, role, department_head_previous_role
         FROM users
         WHERE id = $1
         FOR UPDATE`,
        [newHeadId]
      );

      if (newUserRes.rows.length === 0) {
        throw new Error('Selected user does not exist.');
      }

      const newUser = newUserRes.rows[0];

      if (!['teacher', 'advisor', 'department_head'].includes(newUser.role)) {
        throw new Error('Only teachers or advisors can be appointed.');
      }

      // A person cannot head two departments simultaneously.
      const existingAssignment = await client.query(
        `SELECT id, name
         FROM departments
         WHERE head_id = $1 AND id <> $2
         LIMIT 1`,
        [newHeadId, departmentId]
      );

      if (existingAssignment.rows.length > 0) {
        throw new Error(
          `This user already heads ${existingAssignment.rows[0].name}.`
        );
      }

      // Restore the previous head's original role.
      if (oldHeadId) {
        await client.query(
          `UPDATE users
           SET role = COALESCE(department_head_previous_role, 'teacher'),
               department_head_previous_role = NULL
           WHERE id = $1 AND role = 'department_head'`,
          [oldHeadId]
        );
      }

      // Save the new head's previous role and promote their account.
      await client.query(
        `UPDATE users
         SET department_head_previous_role =
               CASE
                 WHEN role = 'department_head'
                 THEN department_head_previous_role
                 ELSE role
               END,
             role = 'department_head'
         WHERE id = $1`,
        [newHeadId]
      );

      // Record the official appointment.
      await client.query(
        `UPDATE departments
         SET head_id = $1
         WHERE id = $2`,
        [newHeadId, departmentId]
      );

      await client.query('COMMIT');

      req.flash('success', 'Department Head appointed successfully.');
      res.redirect(`/sis/admin/faculties/${facultyId}`);

    } catch (err) {
      await client.query('ROLLBACK');
      console.error('Department Head Assignment Error:', err);
      req.flash('error', err.message);
      res.redirect(`/sis/admin/faculties/${req.params.facultyId}`);

    } finally {
      client.release();
    }
  }
);


app.post('/sis/admin/faculties/:id/toggle', requireRole('admin'), async (req, res) => {
  try {
    await pool.query(`UPDATE faculties SET is_active = NOT is_active WHERE id = $1`, [req.params.id]);
    req.flash('success', 'Faculty status updated.');
    res.redirect('/sis/admin/faculties');
  } catch (err) { res.status(500).send("Toggle Error: " + err.message); }
});

app.get('/sis/admin/sections', requireRole('admin'), async (req, res) => {
  try {
    const coursesRes = await pool.query(`SELECT * FROM courses ORDER BY semester_number ASC, code ASC`);
    const sectionsRes = await pool.query(`SELECT s.*, u.full_name as teacher_name FROM course_sections s LEFT JOIN users u ON u.id = s.teacher_id`);
    const sectionsByCourse = {};
    sectionsRes.rows.forEach(sec => {
      if (!sectionsByCourse[sec.course_id]) sectionsByCourse[sec.course_id] = [];
      sectionsByCourse[sec.course_id].push(sec);
    });
    res.render('admin-sections', { user: req.session.user, courses: coursesRes.rows, sectionsByCourse: sectionsByCourse });
  } catch (err) { res.status(500).send("Error: " + err.message); }
});

app.get('/sis/admin/sections/:course_id/new', requireRole('admin'), async (req, res) => {
  try {
    const courseRes = await pool.query(`SELECT * FROM courses WHERE id = $1`, [req.params.course_id]);
    if (courseRes.rows.length === 0) return res.redirect('/sis/admin/sections');
    const teachersRes = await pool.query(`SELECT id, full_name FROM users WHERE role = 'teacher' ORDER BY full_name`);
    res.render('admin-section-new', { user: req.session.user, course: courseRes.rows[0], teachers: teachersRes.rows });
  } catch (err) { res.status(500).send("Error: " + err.message); }
});

app.post('/sis/admin/sections/:course_id/new', requireRole('admin'), async (req, res) => {
  const courseId = Number(req.params.course_id);
  const { group_name, teacher_id, day_of_week, start_time, end_time, room, quota } = req.body;
  try {
    await pool.query(`INSERT INTO course_sections (course_id, group_name, teacher_id, day_of_week, start_time, end_time, room, max_capacity) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [courseId, group_name, teacher_id ? Number(teacher_id) : null, day_of_week, start_time, end_time, room, quota ? Number(quota) : 40]);
    req.flash('success', 'New group created successfully.');
    res.redirect('/sis/admin/sections');
  } catch (err) {
    req.flash('error', 'Error creating group: ' + err.message);
    res.redirect('/sis/admin/sections/' + courseId + '/new');
  }
});

// ============================================
// --- CENTRAL ADMIN: STUDENT REGISTRATIONS ---
// ============================================
app.get('/sis/admin/registrations', requireRole('admin'), async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT 
        cr.id AS reg_id,
        cr.requested_at,
        cr.status,
        u.full_name AS student_name,
        u.username,
        c.code AS course_code,
        c.title AS course_title
      FROM course_registrations cr
      JOIN users u ON u.id = cr.student_id
      JOIN courses c ON c.id = cr.course_id
      WHERE cr.status = 'pending_advisor'
      ORDER BY cr.requested_at DESC
    `);

    res.render('admin-registrations', {
      user: req.session.user,
      registrations: result.rows,
      flash: req.flash ? req.flash() : {}
    });
  } catch (err) {
    res.status(500).send("Registrations Error: " + err.message);
  }
});

// ============================================
// --- CENTRAL ADMIN: COURSE WITHDRAWALS ---
// ============================================



// ============================================================
// ACADEMIC ADVISOR — COURSE WITHDRAWAL REVIEW
// ============================================================

app.get('/sis/advisor/withdrawals', requireRole('advisor'), async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        w.*,
        u.full_name AS student_name,
        u.username,
        c.code AS course_code,
        c.title AS course_name,
        cs.group_name
      FROM course_withdrawals w
      JOIN users u ON u.id = w.student_id
      JOIN courses c ON c.id = w.course_id
      LEFT JOIN course_sections cs ON cs.id = w.section_id
      WHERE w.status = 'advisor_review'
      ORDER BY w.requested_at ASC
    `);

    res.render('advisor-withdrawals', {
      user: req.user,
      requests: result.rows,
      flash: null
    });
  } catch (err) {
    console.error('Advisor withdrawal loading error:', err);
    res.status(500).send('Unable to load withdrawal requests.');
  }
});


app.post(
  '/sis/advisor/withdrawals/:id/review',
  requireRole('advisor'),
  async (req, res) => {
    const withdrawalId = Number(req.params.id);
    const decision = String(req.body.decision || '').trim();
    const comments = String(req.body.comments || '').trim();

    const actorId = req.session?.user?.id || req.user?.id;

    if (!Number.isInteger(withdrawalId) || withdrawalId <= 0) {
      return res.status(400).send('Invalid withdrawal request.');
    }

    if (!actorId) {
      return res.status(401).send('Please sign in again.');
    }

    if (!['recommended', 'not_recommended', 'more_info'].includes(decision)) {
      return res.status(400).send('Invalid advisor decision.');
    }

    if (comments.length > 2000) {
      return res.status(400).send('Comments cannot exceed 2000 characters.');
    }

    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      const requestResult = await client.query(
        `SELECT id, status
         FROM course_withdrawals
         WHERE id = $1
         FOR UPDATE`,
        [withdrawalId]
      );

      if (requestResult.rowCount === 0) {
        await client.query('ROLLBACK');
        return res.status(404).send('Withdrawal request not found.');
      }

      const withdrawal = requestResult.rows[0];

      if (withdrawal.status !== 'advisor_review') {
        await client.query('ROLLBACK');
        return res.status(409).send('This request is no longer awaiting advisor review.');
      }

      let newStatus;

      if (decision === 'recommended') {
        newStatus = 'hod_review';
      } else if (decision === 'not_recommended') {
        newStatus = 'advisor_not_recommended';
      } else {
        newStatus = 'student_action_required';
      }

      await client.query(
        `UPDATE course_withdrawals
         SET advisor_decision = $1,
             advisor_comments = $2,
             advisor_reviewed_by = $3,
             advisor_reviewed_at = NOW(),
             status = $4,
             information_requested_by =
               CASE WHEN $1 = 'more_info' THEN 'advisor' ELSE NULL END,
             information_requested_at =
               CASE WHEN $1 = 'more_info' THEN NOW() ELSE NULL END,
             updated_at = NOW()
         WHERE id = $5`,
        [decision, comments, actorId, newStatus, withdrawalId]
      );

      await client.query(
        `INSERT INTO course_withdrawal_history
          (withdrawal_id, action, actor_id, actor_role,
           previous_status, new_status, description)
         VALUES ($1, $2, $3, 'advisor', $4, $5, $6)`,
        [
          withdrawalId,
          `advisor_${decision}`,
          actorId,
          withdrawal.status,
          newStatus,
          comments || `Advisor decision: ${decision.replaceAll('_', ' ')}`
        ]
      );

      await client.query('COMMIT');

      res.redirect('/sis/advisor/withdrawals');
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        console.error('Advisor withdrawal rollback error:', rollbackError);
      }

      console.error('Advisor withdrawal review error:', err);
      res.status(500).send('Unable to save advisor decision.');
    } finally {
      client.release();
    }
  }
);



// ============================================================
// HEAD OF DEPARTMENT — COURSE WITHDRAWAL REVIEW
// ============================================================

// HOD withdrawal review queue
app.get('/sis/hod/withdrawals', requireRole('department_head'), async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        w.*,
        u.full_name AS student_name,
        u.username,
        c.code AS course_code,
        c.title AS course_name,
        cs.group_name
      FROM course_withdrawals w
      JOIN users u ON u.id = w.student_id
      JOIN courses c ON c.id = w.course_id
      LEFT JOIN course_sections cs ON cs.id = w.section_id
      WHERE w.status = 'hod_review'
      ORDER BY w.requested_at ASC
    `);

    res.render('hod-withdrawals', {
      user: req.session.user,
      requests: result.rows,
      flash: req.flash ? req.flash() : {}
    });

  } catch (err) {
    console.error('HOD withdrawal loading error:', err);
    res.status(500).send('Unable to load HOD withdrawal requests.');
  }
});


// HOD decision submission
app.post(
  '/sis/hod/withdrawals/:id/review',
  requireRole('department_head'),
  async (req, res) => {
    const withdrawalId = Number(req.params.id);
    const decision = String(req.body.decision || '').trim();
    const comments = String(req.body.comments || '').trim();

    const actorId = req.session?.user?.id || req.user?.id;

    if (!Number.isInteger(withdrawalId) || withdrawalId <= 0) {
      return res.status(400).send('Invalid withdrawal request.');
    }

    if (!actorId) {
      return res.status(401).send('Unable to identify the HOD account.');
    }

    if (!['recommended', 'not_recommended', 'more_info'].includes(decision)) {
      return res.status(400).send('Invalid HOD decision.');
    }

    if (!comments || comments.length > 2000) {
      return res.status(400).send('Comments are required and must not exceed 2000 characters.');
    }

    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      const requestResult = await client.query(
        `SELECT id, status, finance_required
         FROM course_withdrawals
         WHERE id = $1
         FOR UPDATE`,
        [withdrawalId]
      );

      if (requestResult.rowCount === 0) {
        await client.query('ROLLBACK');
        return res.status(404).send('Withdrawal request not found.');
      }

      const withdrawal = requestResult.rows[0];

      if (withdrawal.status !== 'hod_review') {
        await client.query('ROLLBACK');
        return res.status(409).send('This request is not awaiting HOD review.');
      }

      let newStatus;

      if (decision === 'recommended') {
        newStatus = withdrawal.finance_required
          ? 'finance_review'
          : 'registrar_review';
      } else if (decision === 'not_recommended') {
        newStatus = 'registrar_review';
      } else {
        newStatus = 'student_action_required';
      }

      await client.query(
        `UPDATE course_withdrawals
         SET hod_decision = $1,
             hod_comments = $2,
             hod_reviewed_by = $3,
             hod_reviewed_at = NOW(),
             status = $4,
             information_requested_by =
               CASE WHEN $1 = 'more_info' THEN 'department_head' ELSE NULL END,
             information_requested_at =
               CASE WHEN $1 = 'more_info' THEN NOW() ELSE NULL END,
             updated_at = NOW()
         WHERE id = $5`,
        [decision, comments, actorId, newStatus, withdrawalId]
      );

      await client.query(
        `INSERT INTO course_withdrawal_history
          (withdrawal_id, action, actor_id, actor_role,
           previous_status, new_status, description)
         VALUES ($1, $2, $3, 'department_head', $4, $5, $6)`,
        [
          withdrawalId,
          `hod_${decision}`,
          actorId,
          withdrawal.status,
          newStatus,
          comments
        ]
      );

      await client.query('COMMIT');

      res.redirect('/sis/hod/withdrawals');

    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        console.error('HOD withdrawal rollback error:', rollbackError);
      }

      console.error('HOD withdrawal review error:', err);
      res.status(500).send('Unable to save HOD decision.');

    } finally {
      client.release();
    }
  }
);

/* =========================================================
   FINANCE COURSE WITHDRAWAL REVIEW
========================================================= */

// Finance withdrawal queue
app.get(
  '/sis/finance/withdrawals',
  requireRole('finance_staff'),
  async (req, res) => {
    try {
      const result = await pool.query(
        `SELECT
           w.*,
           w.id AS withdrawal_id,
           u.full_name AS student_name,
           u.username,
           c.code AS course_code,
           c.title AS course_name,
           cs.group_name
         FROM course_withdrawals w
         JOIN users u ON u.id = w.student_id
         JOIN courses c ON c.id = w.course_id
         LEFT JOIN course_sections cs ON cs.id = w.section_id
         WHERE w.finance_required = TRUE
           AND w.status IN (
             'finance_review',
             'finance_hold',
             'finance_information_required'
           )
         ORDER BY w.requested_at ASC`
      );

      res.render('finance-withdrawals', {
        user: req.session?.user || req.user,
        requests: result.rows,
        flash: null
      });
    } catch (err) {
      console.error('Finance withdrawal queue error:', err);
      res.status(500).send('Unable to load Finance withdrawal requests.');
    }
  }
);

// Finance review decision
app.post(
  '/sis/finance/withdrawals/:id/review',
  requireRole('finance_staff'),
  async (req, res) => {
    const withdrawalId = Number.parseInt(req.params.id, 10);
    const decision = String(req.body.decision || '').trim();
    const comments = String(req.body.comments || '').trim();
    const actorId = req.session?.user?.id || req.user?.id;

    const allowedDecisions = [
      'cleared',
      'outstanding_balance',
      'not_applicable',
      'pending_information'
    ];

    if (!Number.isInteger(withdrawalId) || withdrawalId < 1) {
      return res.status(400).send('Invalid withdrawal request.');
    }

    if (!allowedDecisions.includes(decision)) {
      return res.status(400).send('Invalid Finance decision.');
    }

    if (!comments || comments.length > 2000) {
      return res.status(400).send('Finance comments are required and must not exceed 2000 characters.');
    }

    if (!actorId) {
      return res.status(401).send('Your session has expired. Please sign in again.');
    }

    const nextStatus = {
      cleared: 'registrar_review',
      not_applicable: 'registrar_review',
      outstanding_balance: 'finance_hold',
      pending_information: 'student_action_required'
    }[decision];

    let client;

    try {
      client = await pool.connect();
      await client.query('BEGIN');

      const current = await client.query(
        `SELECT *
         FROM course_withdrawals
         WHERE id = $1
           AND finance_required = TRUE
         FOR UPDATE`,
        [withdrawalId]
      );

      if (!current.rows.length) {
        await client.query('ROLLBACK');
        return res.status(404).send('Finance withdrawal request not found.');
      }

      const withdrawal = current.rows[0];

      const allowedStatuses = [
        'finance_review',
        'finance_hold',
        'finance_information_required'
      ];

      if (!allowedStatuses.includes(withdrawal.status)) {
        await client.query('ROLLBACK');
        return res.status(409).send(
          'This request is not currently available for Finance review.'
        );
      }

      await client.query(
        `UPDATE course_withdrawals
         SET finance_decision = $1,
             finance_comments = $2,
             finance_reviewed_by = $3,
             finance_reviewed_at = NOW(),
             status = $4,
             information_requested_by =
               CASE WHEN $1 = 'pending_information' THEN 'finance' ELSE NULL END,
             information_requested_at =
               CASE WHEN $1 = 'pending_information' THEN NOW() ELSE NULL END,
             updated_at = NOW()
         WHERE id = $5`,
        [decision, comments, actorId, nextStatus, withdrawalId]
      );

      await client.query(
        `INSERT INTO course_withdrawal_history
          (withdrawal_id, action, actor_id, actor_role,
           previous_status, new_status, description)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          withdrawalId,
          `finance_${decision}`,
          actorId,
          'finance_staff',
          withdrawal.status,
          nextStatus,
          comments
        ]
      );

      await client.query('COMMIT');

      return res.redirect('/sis/finance/withdrawals');
    } catch (err) {
      if (client) {
        try {
          await client.query('ROLLBACK');
        } catch (rollbackError) {
          console.error('Finance withdrawal rollback error:', rollbackError);
        }
      }

      console.error('Finance withdrawal review error:', err);
      return res.status(500).send('Unable to save the Finance review.');
    } finally {
      if (client) client.release();
    }
  }
);


// ============================================
// --- ADMIN / REGISTRAR: COURSE WITHDRAWALS ---
// ============================================
app.get('/sis/admin/withdrawals', requireRole('admin'), async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        w.*,
        w.id AS withdrawal_id,
        u.full_name AS student_name,
        u.username,
        c.code AS course_code,
        c.title AS course_name,
        cs.group_name,
        cs.day_of_week,
        cs.start_time,
        cs.end_time
      FROM course_withdrawals w
      JOIN users u ON u.id = w.student_id
      JOIN courses c ON c.id = w.course_id
      LEFT JOIN course_sections cs ON cs.id = w.section_id
      ORDER BY w.requested_at DESC
    `);

    res.render('registrar-withdrawals', {
      user: req.session.user,
      requests: result.rows,
      flash: req.flash ? req.flash() : {}
    });
  } catch (err) {
    console.error('Registrar withdrawals loading error:', err);
    res.status(500).send('Unable to load Registrar withdrawals.');
  }
});



// ============================================
// --- REGISTRAR: FINAL WITHDRAWAL DECISION ---
// ============================================
app.post(
  '/sis/admin/withdrawals/:id/decision',
  requireRole('admin'),
  async (req, res) => {
    const withdrawalId = Number(req.params.id);
    const decision = String(req.body.decision || '').trim();
    const comments = String(req.body.comments || '').trim();

    const actorId = req.session?.user?.id || req.user?.id;

    if (!Number.isInteger(withdrawalId) || withdrawalId <= 0) {
      return res.status(400).send('Invalid withdrawal request.');
    }

    if (!['approved', 'rejected', 'more_info'].includes(decision)) {
      return res.status(400).send('Invalid Registrar decision.');
    }

    if (!actorId) {
      return res.status(401).send('Please sign in again.');
    }

    if (comments.length > 2000) {
      return res.status(400).send('Comments cannot exceed 2000 characters.');
    }

    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      const requestResult = await client.query(
        `SELECT *
         FROM course_withdrawals
         WHERE id = $1
         FOR UPDATE`,
        [withdrawalId]
      );

      if (!requestResult.rows.length) {
        throw new Error('Withdrawal request not found.');
      }

      const request = requestResult.rows[0];

      if (!['registrar_review', 'pending_registrar'].includes(request.status)) {
        throw new Error('This request is not awaiting Registrar review.');
      }

      if (
        decision === 'approved' &&
        request.finance_required &&
        request.finance_decision !== 'cleared'
      ) {
        throw new Error('Finance clearance is required before approval.');
      }

      const newStatus =
        decision === 'approved' ? 'approved' :
        decision === 'rejected' ? 'rejected' :
        'student_action_required';

      await client.query(
        `UPDATE course_withdrawals
         SET registrar_decision = $1,
             registrar_comments = $2,
             registrar_reviewed_by = $3,
             registrar_reviewed_at = NOW(),
             status = $4,
             information_requested_by =
               CASE WHEN $1 = 'more_info' THEN 'registrar' ELSE NULL END,
             information_requested_at =
               CASE WHEN $1 = 'more_info' THEN NOW() ELSE NULL END,
             updated_at = NOW()
         WHERE id = $5`,
        [decision, comments, actorId, newStatus, withdrawalId]
      );

      await client.query(
        `INSERT INTO course_withdrawal_history (
          withdrawal_id,
          action,
          actor_id,
          actor_role,
          previous_status,
          new_status,
          description
        )
        VALUES ($1, $2, $3, 'admin', $4, $5, $6)`,
        [
          withdrawalId,
          'registrar_' + decision,
          actorId,
          request.status,
          newStatus,
          comments || 'Registrar decision: ' + decision
        ]
      );

      await client.query('COMMIT');

      if (req.flash) {
        req.flash('success', 'Registrar decision saved successfully.');
      }

      return res.redirect('/sis/admin/withdrawals');

    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        console.error('Registrar rollback error:', rollbackError);
      }

      console.error('Registrar decision error:', err);
      return res.status(400).send(
        err.message || 'Unable to save Registrar decision.'
      );

    } finally {
      client.release();
    }
  }
);


// ============================================
// --- REGISTRAR: PROCESS APPROVED WITHDRAWAL ---
// ============================================
app.post(
  '/sis/admin/withdrawals/:id/process',
  requireRole('admin'),
  async (req, res) => {
    const withdrawalId = Number(req.params.id);
    const effectiveDate = req.body.effective_date;
    const notes = String(req.body.processing_notes || '').trim();
    const actorId = req.session?.user?.id || req.user?.id;

    if (!Number.isInteger(withdrawalId) || withdrawalId <= 0) {
      return res.status(400).send('Invalid withdrawal request.');
    }

    if (!actorId) {
      return res.status(401).send('Please sign in again.');
    }

    if (
      !effectiveDate ||
      !/^\d{4}-\d{2}-\d{2}$/.test(effectiveDate) ||
      Number.isNaN(Date.parse(effectiveDate))
    ) {
      return res.status(400).send('A valid effective date is required.');
    }

    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      const result = await client.query(
        `SELECT *
         FROM course_withdrawals
         WHERE id = $1
         FOR UPDATE`,
        [withdrawalId]
      );

      if (!result.rows.length) {
        throw new Error('Withdrawal request not found.');
      }

      const request = result.rows[0];

      if (request.status !== 'approved') {
        throw new Error('Only approved withdrawals can be processed.');
      }

      if (
        request.finance_required &&
        request.finance_decision !== 'cleared'
      ) {
        throw new Error('Finance clearance is required.');
      }

      // Find exactly one active enrollment for this student,
      // course and section.
      const enrollmentResult = await client.query(
        `SELECT id
         FROM enrollments
         WHERE user_id = $1
           AND course_id = $2
           AND section_id = $3
           AND COALESCE(status, '') <> 'withdrawn'
         ORDER BY id DESC
         LIMIT 1
         FOR UPDATE`,
        [
          request.student_id,
          request.course_id,
          request.section_id
        ]
      );

      // Find the exact course registration associated with
      // this withdrawal request.
      let registrationResult;

      if (request.registration_id) {
        registrationResult = await client.query(
          `SELECT id
           FROM course_registrations
           WHERE id = $1
             AND student_id = $2
             AND course_id = $3
             AND section_id = $4
             AND COALESCE(status, '') <> 'withdrawn'
           FOR UPDATE`,
          [
            request.registration_id,
            request.student_id,
            request.course_id,
            request.section_id
          ]
        );
      } else {
        // Fallback for older withdrawal requests without registration_id.
        registrationResult = await client.query(
          `SELECT id
           FROM course_registrations
           WHERE student_id = $1
             AND course_id = $2
             AND section_id = $3
             AND COALESCE(status, '') <> 'withdrawn'
           ORDER BY id DESC
           LIMIT 1
           FOR UPDATE`,
          [
            request.student_id,
            request.course_id,
            request.section_id
          ]
        );
      }

      const enrollmentId = enrollmentResult.rows[0]?.id;
      const registrationId = registrationResult.rows[0]?.id;

      if (!enrollmentId && !registrationId) {
        throw new Error(
          'No matching active enrollment or course registration was found. Nothing was changed.'
        );
      }

      // Update only the selected enrollment.
      if (enrollmentId) {
        await client.query(
          `UPDATE enrollments
           SET status = 'withdrawn',
               status_changed_at = NOW()
           WHERE id = $1`,
          [enrollmentId]
        );
      }

      // Update only the exact selected course registration.
      if (registrationId) {
        await client.query(
          `UPDATE course_registrations
           SET status = 'withdrawn',
               reviewed_at = NOW(),
               reviewed_by = $1,
               notes = COALESCE(notes, '') ||
                 CASE
                   WHEN COALESCE(notes, '') = '' THEN ''
                   ELSE E'\n'
                 END ||
                 $2
           WHERE id = $3`,
          [
            actorId,
            'Withdrawal processed. Request #' + withdrawalId,
            registrationId
          ]
        );
      }

      // Mark the withdrawal request as officially processed.
      await client.query(
        `UPDATE course_withdrawals
         SET status = 'processed',
             effective_date = $1,
             processed_by = $2,
             processed_at = NOW(),
             updated_at = NOW(),
             admin_notes = COALESCE(admin_notes, '') ||
               CASE
                 WHEN COALESCE(admin_notes, '') = '' THEN ''
                 ELSE E'\n'
               END ||
               $3
         WHERE id = $4`,
        [
          effectiveDate,
          actorId,
          notes,
          withdrawalId
        ]
      );

      // Preserve the complete audit history.
      await client.query(
        `INSERT INTO course_withdrawal_history (
          withdrawal_id,
          action,
          actor_id,
          actor_role,
          previous_status,
          new_status,
          description
        )
        VALUES ($1, 'withdrawal_processed', $2, 'admin', 'approved', 'processed', $3)`,
        [
          withdrawalId,
          actorId,
          notes || 'Official course withdrawal processed.'
        ]
      );

      await client.query('COMMIT');

      if (req.flash) {
        req.flash('success', 'Withdrawal processed successfully.');
      }

      return res.redirect('/sis/admin/withdrawals');

    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        console.error('Withdrawal rollback error:', rollbackError);
      }

      console.error('Withdrawal processing error:', err);

      return res.status(400).send(
        err.message || 'Unable to process withdrawal.'
      );

    } finally {
      client.release();
    }
  }
);


app.post('/sis/admin/registrations/:id/action', requireRole('admin'), async (req, res) => {
  try {
    const regId = req.params.id;
    const action = req.body.action;
    const newStatus = action === 'approve' ? 'approved' : 'rejected';

    await pool.query(`
      UPDATE course_registrations
      SET status = $1
      WHERE id = $2
    `, [newStatus, regId]);

    if (req.flash) req.flash('success', `Registration ${newStatus} successfully.`);
    res.redirect('/sis/admin/registrations');
  } catch (err) {
    res.status(500).send("Action Error: " + err.message);
  }
});

app.get('/sis/admin/finance', requireRole('admin'), async (req, res) => {
  try {
    const feesRes = await pool.query(`SELECT * FROM fee_structure ORDER BY program, semester`);
    const studentsRes = await pool.query(`SELECT u.id, u.full_name, u.username, sp.class_level, sp.current_semester FROM users u JOIN student_profiles sp ON sp.user_id = u.id WHERE u.role = 'student'`);
    const balances = [];
    for (const student of studentsRes.rows) {
      const matchingFee = feesRes.rows.find(f => f.program.toLowerCase().trim() === student.class_level.toLowerCase().trim() && Number(f.semester) === Number(student.current_semester));
      const totalFee = matchingFee ? Number(matchingFee.amount) : 0;
      const paidRes = await pool.query(`SELECT COALESCE(SUM(amount), 0) as total FROM payments WHERE student_id = $1`, [student.id]);
      const totalPaid = Number(paidRes.rows[0].total);
      balances.push({ ...student, total_fee: totalFee, total_paid: totalPaid, balance: totalFee - totalPaid });
    }
    res.render('admin-finance', { user: req.session.user, fees: feesRes.rows, balances });
  } catch (err) { res.status(500).send("Error: " + err.message); }
});

app.post('/sis/admin/finance/new', requireRole('admin'), async (req, res) => {
  const { program, semester, amount } = req.body;
  try {
    await pool.query(`INSERT INTO fee_structure (program, semester, amount) VALUES ($1, $2, $3)`, [program, Number(semester), Number(amount)]);
    req.flash('success', 'Fee structure added.');
    res.redirect('/sis/admin/finance');
  } catch (err) {
    req.flash('error', 'Error adding fee: ' + err.message);
    res.redirect('/sis/admin/finance');
  }
});

app.get('/sis/admin/documents', requireRole('admin'), async (req, res) => {
  try {
    const requestsRes = await pool.query(`SELECT dr.*, u.full_name as student_name, u.username FROM document_requests dr JOIN users u ON u.id = dr.student_id ORDER BY dr.requested_at DESC`);
    res.render('admin-documents', { user: req.session.user, requests: requestsRes.rows });
  } catch (err) { res.status(500).send("Error: " + err.message); }
});

app.post('/sis/admin/documents/:id/status', requireRole('admin'), async (req, res) => {
  const { status, admin_notes } = req.body; 
  const requestId = req.params.id;
  try {
    await pool.query(`UPDATE document_requests SET status = $1, admin_notes = $2, seen_by_student = false WHERE id = $3`, [status, admin_notes || null, requestId]);
    const infoRes = await pool.query(`SELECT u.email, u.full_name, dr.document_type FROM document_requests dr JOIN users u ON u.id = dr.student_id WHERE dr.id = $1`, [requestId]);
    if (infoRes.rows.length > 0) {
      const s = infoRes.rows[0];
      const statusLabel = status === 'ready' ? 'APPROVED ✅' : 'REJECTED ❌';
      try {
        await resend.emails.send({
          from: 'LuxMind Registrar <onboarding@resend.dev>',
          to: s.email,
          subject: `LuxMind SIS - Document Request ${statusLabel}`,
          html: `<div style="font-family: Arial, sans-serif; padding: 20px; background: #f7fafd; border: 1px solid #d9e6f2; border-radius: 8px;"><h2 style="color: #0a1e32;">LuxMind University</h2><p>Dear <strong>${s.full_name}</strong>,</p><p>Your document request for <strong>${s.document_type}</strong> has been <strong style="color:${status === 'ready' ? 'green' : 'red'};">${statusLabel}</strong>.</p>${admin_notes ? `<p><strong>Message from the Registrar:</strong> ${admin_notes}</p>` : ''}<p>Please log in to your Student Portal to view and download your document.</p><a href="${process.env.APP_URL}/sis/my/documents" style="display: inline-block; padding: 12px 24px; background: #0a1e32; color: #fff; text-decoration: none; border-radius: 6px; margin-top: 15px;">Go to Student Portal</a></div>`
        });
      } catch (mailErr) { console.error('Resend API Error:', mailErr); }
    }

    await pool.query(`
      INSERT INTO audit_logs (user_id, action, details) 
      VALUES ($1, 'DOC_${status.toUpperCase()}', 'Updated document request ID ${requestId} to ${status}')
    `, [req.session.user.id]);

    req.flash('success', 'Request status updated and email sent.');
    res.redirect('/sis/admin/documents');
  } catch (err) { res.status(500).send("Error: " + err.message); }
});

// ============================================
// --- ADMIN: EXAM PROGRAM ---
// ============================================
app.get('/sis/admin/exams', requireRole('admin'), async (req, res) => {
  try {
    const examsRes = await pool.query(`SELECT e.*, c.code, c.title FROM exams e JOIN courses c ON c.id = e.course_id ORDER BY e.exam_date ASC`);
    const coursesRes = await pool.query(`SELECT id, code, title FROM courses ORDER BY code`);
    res.render('admin-exams', { user: req.session.user, exams: examsRes.rows, courses: coursesRes.rows });
  } catch (err) { res.status(500).send("Error: " + err.message); }
});

app.post('/sis/admin/exams/new', requireRole('admin'), async (req, res) => {
  const { course_id, exam_type, exam_date, start_time, room } = req.body;
  try {
    await pool.query(`INSERT INTO exams (course_id, exam_type, exam_date, start_time, room) VALUES ($1, $2, $3, $4, $5)`, [Number(course_id), exam_type, exam_date, start_time, room]);
    req.flash('success', 'Exam scheduled successfully.');
    res.redirect('/sis/admin/exams');
  } catch (err) { res.status(500).send("Error: " + err.message); }
});

// ============================================
// --- STUDENT: EXAM PROGRAM ---
// ============================================
app.get('/sis/my/exams', requireRole('student'), async (req, res) => {
  try {
    const examsRes = await pool.query(`SELECT e.*, c.code, c.title FROM exams e JOIN courses c ON c.id = e.course_id JOIN enrollments en ON en.course_id = c.id WHERE en.user_id = $1 ORDER BY e.exam_date ASC`, [req.session.user.id]);
    res.render('student-exams', { user: req.session.user, exams: examsRes.rows });
  } catch (err) { res.status(500).send("Error: " + err.message); }
});

// ============================================
// --- STUDENT: EXAM RESULTS ---
// ============================================
app.get('/sis/my/exam-results', requireRole('student'), async (req, res) => {
  try {
    const resultsRes = await pool.query(`SELECT c.code, c.title, c.credits, g.midterm_grade, g.final_grade, g.letter_grade, g.gpa_points FROM grades g JOIN course_sections s ON s.id = g.section_id JOIN courses c ON c.id = s.course_id WHERE g.student_id = $1 AND g.is_published = true ORDER BY c.code ASC`, [req.session.user.id]);
    let totalPoints = 0;
    let totalCredits = 0;
    resultsRes.rows.forEach(r => {
      totalCredits += Number(r.credits);
      totalPoints += (Number(r.gpa_points) * Number(r.credits));
    });
    const semesterGPA = totalCredits > 0 ? (totalPoints / totalCredits).toFixed(2) : '0.00';
    res.render('student-exam-results', { user: req.session.user, results: resultsRes.rows, semesterGPA: semesterGPA });
  } catch (err) { res.status(500).send("Error: " + err.message); }
});

// ============================================
// --- FACULTY: MY COURSES ---
// ============================================
app.get('/sis/faculty/courses', requireRole('teacher', 'advisor'), async (req, res) => {
  try {
    const coursesRes = await pool.query(`SELECT s.id as section_id, c.id as course_id, c.code, c.title, c.credits, s.group_name, s.day_of_week, s.start_time, s.room, (SELECT COUNT(*) FROM enrollments e WHERE e.section_id = s.id) as student_count FROM course_sections s JOIN courses c ON c.id = s.course_id WHERE s.teacher_id = $1`, [req.session.user.id]);
    res.render('faculty-courses', { user: req.session.user, courses: coursesRes.rows, greeting: getGreeting() });
  } catch (err) { res.status(500).send("Error: " + err.message); }
});

// ============================================
// --- STUDENT: COURSE MATERIALS ---
// ============================================
app.get('/sis/my/materials', requireRole('student'), async (req, res) => {
  try {
    const sectionsRes = await pool.query(`
      SELECT s.id AS section_id, c.code, c.title, c.credits, s.group_name, u.full_name AS teacher_name
      FROM enrollments e
      JOIN course_sections s ON s.id = e.section_id
      JOIN courses c ON c.id = s.course_id
      LEFT JOIN users u ON u.id = s.teacher_id
      WHERE e.user_id = $1
      ORDER BY c.code ASC
    `, [req.session.user.id]);

    res.render('student-materials-hub', { 
      user: req.session.user, 
      sections: sectionsRes.rows,
      greeting: getGreeting()
    });
  } catch (err) { res.status(500).send("Materials Hub Error: " + err.message); }
});

app.get('/sis/my/materials/:section_id', requireRole('student'), async (req, res) => {
  try {
    const enrollCheck = await pool.query(`
      SELECT s.id, c.code, c.title, c.credits, s.group_name, s.moodle_url, u.full_name AS teacher_name
      FROM enrollments e
      JOIN course_sections s ON s.id = e.section_id
      JOIN courses c ON c.id = s.course_id
      LEFT JOIN users u ON u.id = s.teacher_id
      WHERE e.user_id = $1 AND s.id = $2
    `, [req.session.user.id, req.params.section_id]);

    if (enrollCheck.rows.length === 0) return res.redirect('/sis/my/materials');
    const section = enrollCheck.rows[0];

    const syllabusRes = await pool.query(`
      SELECT * FROM syllabus_versions WHERE section_id = $1 AND is_current = true LIMIT 1
    `, [req.params.section_id]);

    const notesRes = await pool.query(`
      SELECT * FROM course_materials WHERE section_id = $1 ORDER BY week_number ASC, uploaded_at DESC
    `, [req.params.section_id]);

    const notesByWeek = {};
    for (let i = 1; i <= 14; i++) notesByWeek[i] = [];
    notesRes.rows.forEach(n => {
      if (notesByWeek[n.week_number]) notesByWeek[n.week_number].push(n);
    });

    res.render('student-materials-detail', {
      user: req.session.user,
      section,
      syllabus: syllabusRes.rows[0] || null,
      notesByWeek,
      greeting: getGreeting()
    });
  } catch (err) { res.status(500).send("Materials Detail Error: " + err.message); }
});

// ============================================
// --- FACULTY: CLASS ROSTER ---
// ============================================
app.get('/sis/faculty/class-roster', requireRole('teacher', 'advisor'), async (req, res) => {
  try {
    const sectionsRes = await pool.query(`
      SELECT 
        s.id AS section_id,
        c.code, c.title, c.credits,
        s.group_name,
        s.day_of_week, s.start_time, s.end_time, s.room,
        (SELECT COUNT(*) FROM enrollments e WHERE e.section_id = s.id) AS student_count
      FROM course_sections s
      JOIN courses c ON c.id = s.course_id
      WHERE s.teacher_id = $1
      ORDER BY c.code ASC, s.group_name ASC
    `, [req.session.user.id]);

    const totalStudents = sectionsRes.rows.reduce((sum, s) => sum + Number(s.student_count), 0);
    const totalCredits = sectionsRes.rows.reduce((sum, s) => sum + Number(s.credits), 0);

    res.render('faculty-class-roster', {
      user: req.session.user,
      sections: sectionsRes.rows,
      totalStudents,
      totalCredits,
      greeting: getGreeting()
    });
  } catch (err) { res.status(500).send("Class Roster Error: " + err.message); }
});

app.get('/sis/faculty/class-roster/:section_id', requireRole('teacher', 'advisor'), async (req, res) => {
  try {
    const sectionRes = await pool.query(`
      SELECT s.id, c.code, c.title, c.credits, s.group_name,
             s.day_of_week, s.start_time, s.end_time, s.room
      FROM course_sections s
      JOIN courses c ON c.id = s.course_id
      WHERE s.id = $1 AND s.teacher_id = $2
    `, [req.params.section_id, req.session.user.id]);

    if (sectionRes.rows.length === 0) return res.redirect('/sis/faculty/class-roster');

    const rosterRes = await pool.query(`
      SELECT 
        u.id AS user_id,
        u.full_name,
        u.email,
        sp.admission_number,
        sp.class_level,
        sp.current_semester,
        sp.phone,
        COUNT(DISTINCT CASE WHEN a.status = 'Present' THEN a.id END) AS present_count,
        COUNT(DISTINCT a.id) AS total_attendance,
        g.midterm_grade,
        g.final_grade,
        g.letter_grade,
        g.gpa_points
      FROM enrollments e
      JOIN users u ON u.id = e.user_id
      LEFT JOIN student_profiles sp ON sp.user_id = u.id
      LEFT JOIN attendance a ON a.student_id = u.id AND a.section_id = e.section_id
      LEFT JOIN grades g ON g.student_id = u.id AND g.section_id = e.section_id
      WHERE e.section_id = $1
      GROUP BY u.id, u.full_name, u.email, sp.admission_number, sp.class_level,
               sp.current_semester, sp.phone, g.midterm_grade, g.final_grade,
               g.letter_grade, g.gpa_points
      ORDER BY u.full_name ASC
    `, [req.params.section_id]);

    const roster = rosterRes.rows.map(r => {
      const present = Number(r.present_count || 0);
      const total = Number(r.total_attendance || 0);
      return {
        ...r,
        attendance_pct: total > 0 ? Math.round((present / total) * 100) : null,
        present_count: present,
        total_attendance: total
      };
    });

    const withAttendance = roster.filter(r => r.attendance_pct !== null);
    const avgAttendance = withAttendance.length > 0
      ? Math.round(withAttendance.reduce((s, r) => s + r.attendance_pct, 0) / withAttendance.length)
      : null;
    const atRiskCount = roster.filter(r => r.attendance_pct !== null && r.attendance_pct < 70).length;
    const gradedCount = roster.filter(r => r.letter_grade).length;

    res.render('faculty-class-roster-detail', {
      user: req.session.user,
      section: sectionRes.rows[0],
      roster,
      avgAttendance,
      atRiskCount,
      gradedCount,
      greeting: getGreeting()
    });
  } catch (err) { res.status(500).send("Roster Detail Error: " + err.message); }
});

// ============================================
// --- FACULTY: PUBLISH GRADES ---
// ============================================
app.get('/sis/faculty/publish-results', requireRole('teacher', 'advisor'), async (req, res) => {
  try {
    const sectionsRes = await pool.query(`
      SELECT s.id AS section_id, c.code, c.title, s.group_name,
             (SELECT COUNT(*) FROM enrollments e WHERE e.section_id = s.id) AS student_count,
             (SELECT COUNT(*) FROM grades g WHERE g.section_id = s.id AND g.letter_grade IS NOT NULL) AS graded_count,
             (SELECT COUNT(*) FROM grades g WHERE g.section_id = s.id AND g.is_published = true AND g.letter_grade IS NOT NULL) AS published_count,
             (SELECT MAX(published_at) FROM grades g WHERE g.section_id = s.id AND g.is_published = true) AS last_published
      FROM course_sections s
      JOIN courses c ON c.id = s.course_id
      WHERE s.teacher_id = $1
      ORDER BY c.code ASC, s.group_name ASC
    `, [req.session.user.id]);

    res.render('faculty-publish-results', { user: req.session.user, sections: sectionsRes.rows, greeting: getGreeting() });
  } catch (err) { res.status(500).send("Publish Hub Error: " + err.message); }
});

app.post('/sis/faculty/grades/:section_id/publish', requireRole('teacher', 'advisor'), async (req, res) => {
  const sectionId = req.params.section_id;
  try {
    const secRes = await pool.query(`SELECT id FROM course_sections WHERE id = $1 AND teacher_id = $2`, [sectionId, req.session.user.id]);
    if (secRes.rows.length === 0) return res.redirect('/sis/faculty/publish-results');

    await pool.query(`
      UPDATE grades 
      SET is_published = true, published_at = NOW()
      WHERE section_id = $1 AND letter_grade IS NOT NULL
    `, [sectionId]);

    req.flash('success', 'Grades published successfully. Students can now see their results.');
    res.redirect('/sis/faculty/publish-results');
  } catch (err) { res.status(500).send("Publish Error: " + err.message); }
});

// ============================================
// --- START SERVER ---
// ============================================
const PORT = process.env.PORT || 3000;
// ======================================================
// DEAN - STAFF ASSIGNMENTS OVERSIGHT
// Read-only view of semester advisor assignments
// ======================================================
app.get(
  '/sis/dean/staff-assignments',
  requireRole('dean'),
  async (req, res) => {
    try {
      const facultyResult = await pool.query(
        `SELECT id, name, code
         FROM faculties
         WHERE dean_id = $1
         LIMIT 1`,
        [req.session.user.id]
      );

      if (facultyResult.rows.length === 0) {
        req.flash('error', 'No faculty is assigned to your Dean account.');
        return res.redirect('/sis/faculty');
      }

      const faculty = facultyResult.rows[0];

      const assignmentsResult = await pool.query(
        `SELECT
            d.id AS department_id,
            d.name AS department_name,
            d.code AS department_code,
            a.id AS assignment_id,
            a.semester_number,
            a.advisor_name,
            a.is_placeholder,
            a.updated_at
         FROM departments d
         LEFT JOIN department_semester_advisors a
            ON a.department_id = d.id
         WHERE d.faculty_id = $1
         ORDER BY d.name ASC, a.semester_number ASC`,
        [faculty.id]
      );

      const assignments = assignmentsResult.rows;

      const departmentResult = await pool.query(
        `SELECT COUNT(*)::int AS total
         FROM departments
         WHERE faculty_id = $1`,
        [faculty.id]
      );

      const stats = {
        departments: departmentResult.rows[0].total,
        assignments: assignments.filter(a => a.assignment_id !== null).length,
        assigned: assignments.filter(
          a => a.assignment_id !== null && !a.is_placeholder
        ).length,
        placeholders: assignments.filter(
          a => a.assignment_id !== null && a.is_placeholder
        ).length
      };

      res.render('dean-staff-assignments', {
        user: req.session.user,
        faculty,
        assignments,
        stats
      });

    } catch (err) {
      console.error('Dean Staff Assignments Error:', err);
      req.flash(
        'error',
        'Unable to load staff assignments: ' + err.message
      );
      res.redirect('/sis/dean');
    }
  }
);




 // ============================================================
 // DEAN - FACULTY STRUCTURE
 // Read-only organizational overview
 // ============================================================
app.get('/sis/dean/faculty-structure', requireRole('dean'), async (req, res) => {
  try {
    const facultyResult = await pool.query(`
      SELECT id, name, code
      FROM faculties
      WHERE dean_id = $1
      LIMIT 1
    `, [req.session.user.id]);

    if (!facultyResult.rows.length) {
      req.flash('error', 'No faculty is assigned to your Dean account.');
      return res.redirect('/sis/dean');
    }

    const faculty = facultyResult.rows[0];

    const departmentsResult = await pool.query(`
      SELECT
        d.id,
        d.name,
        d.code,
        d.head_id,
        head.full_name AS head_name,
        head.username AS head_username,

        (
          SELECT COUNT(*)::int
          FROM users u
          WHERE u.department_id = d.id
            AND u.faculty_id = d.faculty_id
            AND u.role IN ('teacher', 'advisor', 'department_head')
        ) AS staff_count,

        (
          SELECT COUNT(*)::int
          FROM users u
          WHERE u.department_id = d.id
            AND u.faculty_id = d.faculty_id
            AND u.role = 'teacher'
        ) AS teacher_count,

        (
          SELECT COUNT(*)::int
          FROM users u
          WHERE u.department_id = d.id
            AND u.faculty_id = d.faculty_id
            AND u.role = 'advisor'
        ) AS advisor_count

      FROM departments d
      LEFT JOIN users head ON head.id = d.head_id
      WHERE d.faculty_id = $1
      ORDER BY d.name ASC
    `, [faculty.id]);

    const departments = departmentsResult.rows;

    const advisorResult = await pool.query(`
      SELECT
        a.id,
        a.department_id,
        a.semester_number,
        a.advisor_name,
        a.is_placeholder,
        d.name AS department_name
      FROM department_semester_advisors a
      INNER JOIN departments d ON d.id = a.department_id
      WHERE d.faculty_id = $1
      ORDER BY d.name ASC, a.semester_number ASC
    `, [faculty.id]);

    const advisors = advisorResult.rows;

    const stats = {
      departments: departments.length,
      departmentHeads: departments.filter(d => d.head_id !== null).length,
      unassignedHeads: departments.filter(d => d.head_id === null).length,
      staff: departments.reduce((sum, d) => sum + Number(d.staff_count || 0), 0),
      teachers: departments.reduce((sum, d) => sum + Number(d.teacher_count || 0), 0),
      advisors: departments.reduce((sum, d) => sum + Number(d.advisor_count || 0), 0),
      semesterAssignments: advisors.length,
      placeholders: advisors.filter(a => a.is_placeholder).length
    };

    res.render('dean-faculty-structure', {
      user: req.session.user,
      faculty,
      departments,
      advisors,
      stats
    });

  } catch (err) {
    console.error('Dean Faculty Structure Error:', err);
    res.status(500).send('Faculty Structure Error: ' + err.message);
  }
});



// ============================================
// DEAN - ACADEMIC PROGRAMS
// Uses existing fee_structure.program data
// ============================================
app.get('/sis/dean/academic-programs', requireRole('dean'), async (req, res) => {
  try {
    const facultyResult = await pool.query(`
      SELECT id, name, code
      FROM faculties
      WHERE dean_id = $1
      LIMIT 1
    `, [req.session.user.id]);

    if (!facultyResult.rows.length) {
      req.flash('error', 'No faculty is assigned to your Dean account.');
      return res.redirect('/sis/dean');
    }

    const faculty = facultyResult.rows[0];

    const programsResult = await pool.query(`
      SELECT
        TRIM(program) AS program_name,
        COUNT(*)::int AS fee_records
      FROM fee_structure
      WHERE program IS NOT NULL
        AND TRIM(program) <> ''
      GROUP BY TRIM(program)
      ORDER BY TRIM(program) ASC
    `);

    const programs = programsResult.rows;

    const stats = {
      totalPrograms: programs.length,
      totalFeeRecords: programs.reduce(
        (total, item) => total + Number(item.fee_records || 0), 0
      )
    };

    res.render('dean-academic-programs', {
      user: req.session.user,
      faculty,
      programs,
      stats
    });

  } catch (err) {
    console.error('Dean Academic Programs Error:', err);
    res.status(500).send('Academic Programs Error: ' + err.message);
  }
});

// =====================================================
// DEAN: COURSES & CURRICULUM
// =====================================================

// Shared helper: identify the faculty assigned to this Dean.
async function getDeanAcademicFaculty(userId) {
  const result = await pool.query(`
    SELECT id, name, code
    FROM faculties
    WHERE dean_id = $1
    LIMIT 1
  `, [userId]);

  return result.rows[0] || null;
}

// Display the Dean's faculty courses and curriculum.
app.get('/sis/dean/courses-curriculum', requireRole('dean'), async (req, res) => {
  try {
    const faculty = await getDeanAcademicFaculty(req.session.user.id);

    if (!faculty) {
      req.flash('error', 'No faculty is assigned to your Dean account.');
      return res.redirect('/sis/dean');
    }

    const [departmentsRes, coursesRes, curriculumRes] = await Promise.all([
      pool.query(`
        SELECT id, name, code
        FROM departments
        WHERE faculty_id = $1
        ORDER BY name
      `, [faculty.id]),

      pool.query(`
        SELECT
          c.id, c.code, c.title, c.description, c.credits,
          c.semester_number, c.accreditation, c.syllabus_url,
          c.moodle_url, c.quota, c.is_published,
          c.department_id, d.name AS department_name,
          c.teacher_id, t.full_name AS teacher_name,
          COUNT(DISTINCT s.id)::int AS section_count,
          COALESCE(SUM(s.max_capacity), 0)::int AS total_capacity
        FROM courses c
        LEFT JOIN departments d ON d.id = c.department_id
        LEFT JOIN users t ON t.id = c.teacher_id
        LEFT JOIN course_sections s ON s.course_id = c.id
        WHERE c.faculty_id = $1
        GROUP BY c.id, d.name, t.full_name
        ORDER BY c.semester_number NULLS LAST, c.code
      `, [faculty.id]),

      pool.query(`
        SELECT
          cu.id, cu.program_level, cu.semester,
          cu.semester_number, cu.course_code, cu.course_name,
          cu.credits, cu.type, cu.accreditation,
          cu.department_id, d.name AS department_name,
          matched.id AS matched_course_id,
          matched.title AS matched_course_title
        FROM curriculum cu
        INNER JOIN departments d ON d.id = cu.department_id
        LEFT JOIN LATERAL (
          SELECT c.id, c.title
          FROM courses c
          WHERE c.department_id = cu.department_id
            AND UPPER(TRIM(c.code)) = UPPER(TRIM(cu.course_code))
          ORDER BY c.id
          LIMIT 1
        ) matched ON TRUE
        WHERE d.faculty_id = $1
        ORDER BY d.name, cu.program_level, cu.semester_number, cu.course_code
      `, [faculty.id])
    ]);

    const courses = coursesRes.rows;
    const curriculum = curriculumRes.rows;

    const stats = {
      courses: courses.length,
      published: courses.filter(c => Number(c.is_published) === 1).length,
      sections: courses.reduce((sum, c) => sum + Number(c.section_count || 0), 0),
      curriculumEntries: curriculum.length,
      matchedEntries: curriculum.filter(c => c.matched_course_id).length,
      unmatchedEntries: curriculum.filter(c => !c.matched_course_id).length
    };

    res.render('dean-courses-curriculum', {
      user: req.session.user,
      faculty,
      departments: departmentsRes.rows,
      courses,
      curriculum,
      stats
    });
  } catch (err) {
    console.error('Dean Courses & Curriculum Error:', err);
    res.status(500).send('Courses & Curriculum Error: ' + err.message);
  }
});


// ============================================================
// DEAN — EXAMINATIONS
// Faculty-level examination oversight (READ ONLY)
// ============================================================

app.get('/sis/dean/examinations', requireRole('dean'), async (req, res) => {
  try {
    const faculty = await getDeanAcademicFaculty(req.session.user.id);

    if (!faculty) {
      return res.status(404).send('No faculty is assigned to this Dean account.');
    }

    const facultyId = faculty.id;

    // 1. Faculty examination overview
    const overviewResult = await pool.query(`
      SELECT
        COUNT(DISTINCT e.id)::int AS total_exams,

        COUNT(DISTINCT e.id) FILTER (
          WHERE e.exam_date >= CURRENT_DATE
        )::int AS upcoming_exams,

        COUNT(DISTINCT e.id) FILTER (
          WHERE e.exam_date < CURRENT_DATE
        )::int AS past_exams,

        COUNT(DISTINCT e.id) FILTER (
          WHERE COALESCE(r.result_count, 0) = 0
        )::int AS exams_without_results,

        COALESCE(SUM(r.result_count), 0)::int AS recorded_results,

        COUNT(DISTINCT d.id)::int AS departments_involved

      FROM exams e
      JOIN courses c ON c.id = e.course_id
      LEFT JOIN departments d ON d.id = c.department_id
      LEFT JOIN LATERAL (
        SELECT COUNT(*)::int AS result_count
        FROM exam_results er
        WHERE er.exam_id = e.id
      ) r ON TRUE
      WHERE COALESCE(c.faculty_id, d.faculty_id) = $1
    `, [facultyId]);

    // 2. Department examination monitoring
    const departmentsResult = await pool.query(`
      SELECT
        d.id AS department_id,
        d.name AS department_name,
        d.code AS department_code,
        u.full_name AS department_head,

        COUNT(DISTINCT e.id)::int AS total_exams,

        COUNT(DISTINCT e.id) FILTER (
          WHERE e.exam_date >= CURRENT_DATE
        )::int AS upcoming_exams,

        COUNT(DISTINCT e.id) FILTER (
          WHERE e.exam_date < CURRENT_DATE
        )::int AS past_exams,

        COUNT(DISTINCT e.id) FILTER (
          WHERE COALESCE(r.result_count, 0) = 0
        )::int AS exams_without_results,

        COALESCE(SUM(r.result_count), 0)::int AS recorded_results

      FROM departments d
      LEFT JOIN users u ON u.id = d.head_id
      LEFT JOIN courses c ON c.department_id = d.id
      LEFT JOIN exams e ON e.course_id = c.id
      LEFT JOIN LATERAL (
        SELECT COUNT(*)::int AS result_count
        FROM exam_results er
        WHERE er.exam_id = e.id
      ) r ON e.id IS NOT NULL

      WHERE d.faculty_id = $1
      GROUP BY d.id, d.name, d.code, u.full_name
      ORDER BY d.name
    `, [facultyId]);

    // 3. Examination calendar and result recording
    const examsResult = await pool.query(`
      SELECT
        e.id,
        e.title,
        e.exam_date,
        e.start_time,
        e.duration_minutes,
        e.room,
        e.max_score,
        e.status,

        c.id AS course_id,
        c.title AS course_title,
        c.code AS course_code,

        d.name AS department_name,

        COALESCE(r.result_count, 0)::int AS recorded_results,

        COALESCE(r.students_with_results, 0)::int
          AS students_with_results,

        COALESCE(t.teacher_names, 'Not assigned')
          AS lecturer_names

      FROM exams e
      JOIN courses c ON c.id = e.course_id
      LEFT JOIN departments d ON d.id = c.department_id

      LEFT JOIN LATERAL (
        SELECT
          COUNT(*)::int AS result_count,
          COUNT(DISTINCT er.student_id)::int AS students_with_results
        FROM exam_results er
        WHERE er.exam_id = e.id
      ) r ON TRUE

      LEFT JOIN LATERAL (
        SELECT STRING_AGG(DISTINCT teacher_name, ', ') AS teacher_names
        FROM (
          SELECT COALESCE(NULLIF(u.full_name, ''), u.username) AS teacher_name
          FROM users u
          WHERE u.id = c.teacher_id

          UNION

          SELECT COALESCE(NULLIF(u.full_name, ''), u.username)
          FROM course_sections cs
          JOIN users u ON u.id = cs.teacher_id
          WHERE cs.course_id = c.id
        ) assigned_teachers
      ) t ON TRUE

      WHERE COALESCE(c.faculty_id, d.faculty_id) = $1
      ORDER BY e.exam_date DESC, e.start_time
    `, [facultyId]);

    // 4. Examination objections
    const objectionsResult = await pool.query(`
      SELECT
        eo.id,
        eo.reason,
        eo.status,
        eo.requested_at,
        eo.resolved_at,
        eo.teacher_response,

        COALESCE(NULLIF(student.full_name, ''), student.username)
          AS student_name,

        c.title AS course_title,
        c.code AS course_code,

        d.name AS department_name,

        cs.group_name

      FROM exam_objections eo
      JOIN course_sections cs ON cs.id = eo.section_id
      JOIN courses c ON c.id = cs.course_id
      LEFT JOIN departments d ON d.id = c.department_id
      JOIN users student ON student.id = eo.student_id

      WHERE COALESCE(c.faculty_id, d.faculty_id) = $1
      ORDER BY eo.requested_at DESC
      LIMIT 100
    `, [facultyId]);

    res.render('dean-examinations', {
      user: req.session.user,
      faculty,
      overview: overviewResult.rows[0],
      departments: departmentsResult.rows,
      exams: examsResult.rows,
      objections: objectionsResult.rows
    });

  } catch (err) {
    console.error('Dean Examinations Error:', err);
    res.status(500).send('Examinations Error: ' + err.message);
  }
});


// ============================================================
// DEAN — GRADES & RESULTS
// Faculty-level academic results oversight (READ ONLY)
// ============================================================

app.get('/sis/dean/grades-results', requireRole('dean'), async (req, res) => {
  try {
    const faculty = await getDeanAcademicFaculty(req.session.user.id);

    if (!faculty) {
      return res.status(404).send('No faculty is assigned to this Dean account.');
    }

    const facultyId = faculty.id;

    // 1. Faculty-wide results overview
    const overviewResult = await pool.query(`
      WITH section_stats AS (
        SELECT
          cs.id AS section_id,
          d.id AS department_id,
          COUNT(g.id)::int AS grade_count,
          COUNT(g.id) FILTER (
            WHERE g.is_published IS TRUE
          )::int AS published_count,
          COUNT(g.id) FILTER (
            WHERE g.is_published IS NOT TRUE
          )::int AS unpublished_count,
          SUM(g.gpa_points) AS total_gpa_points,
          COUNT(g.gpa_points)::int AS gpa_count
        FROM course_sections cs
        JOIN courses c ON c.id = cs.course_id
        LEFT JOIN departments d ON d.id = c.department_id
        LEFT JOIN grades g ON g.section_id = cs.id
        WHERE COALESCE(c.faculty_id, d.faculty_id) = $1
        GROUP BY cs.id, d.id
      )
      SELECT
        COALESCE(SUM(grade_count), 0)::int AS total_grade_records,
        COALESCE(SUM(published_count), 0)::int AS published_results,
        COALESCE(SUM(unpublished_count), 0)::int AS unpublished_results,
        COUNT(*) FILTER (WHERE grade_count = 0)::int
          AS sections_without_grades,
        COUNT(DISTINCT department_id)::int AS departments_involved,
        ROUND(
          SUM(total_gpa_points) /
          NULLIF(SUM(gpa_count), 0),
          2
        ) AS faculty_average_gpa
      FROM section_stats
    `, [facultyId]);

    // 2. Department performance overview
    const departmentsResult = await pool.query(`
      SELECT
        d.id AS department_id,
        d.name AS department_name,
        d.code AS department_code,
        head.full_name AS department_head,

        COUNT(DISTINCT cs.id)::int AS total_sections,

        COUNT(DISTINCT g.id)::int AS total_grade_records,

        COUNT(DISTINCT g.id) FILTER (
          WHERE g.is_published IS TRUE
        )::int AS published_results,

        COUNT(DISTINCT g.id) FILTER (
          WHERE g.is_published IS NOT TRUE
        )::int AS unpublished_results,

        COUNT(DISTINCT cs.id) FILTER (
          WHERE cs.id IS NOT NULL
          AND NOT EXISTS (
            SELECT 1
            FROM grades gx
            WHERE gx.section_id = cs.id
          )
        )::int AS sections_without_grades,

        ROUND(AVG(g.gpa_points), 2) AS average_gpa

      FROM departments d
      LEFT JOIN users head ON head.id = d.head_id
      LEFT JOIN courses c ON c.department_id = d.id
      LEFT JOIN course_sections cs ON cs.course_id = c.id
      LEFT JOIN grades g ON g.section_id = cs.id

      WHERE d.faculty_id = $1
      GROUP BY d.id, d.name, d.code, head.full_name
      ORDER BY d.name
    `, [facultyId]);

    // 3. Individual grade records
    const gradesResult = await pool.query(`
      SELECT
        g.id AS grade_id,
        g.midterm_grade,
        g.final_grade,
        g.letter_grade,
        g.gpa_points,
        g.is_published,
        g.published_at,
        g.created_at AS grade_created_at,

        COALESCE(
          NULLIF(student.full_name, ''),
          student.username,
          'Unknown student'
        ) AS student_name,

        c.id AS course_id,
        c.title AS course_title,
        c.code AS course_code,
        c.credits,

        d.name AS department_name,

        cs.id AS section_id,
        cs.group_name,

        COALESCE(
          NULLIF(teacher.full_name, ''),
          teacher.username,
          'Not assigned'
        ) AS lecturer_name,

        ap.academic_year,
        ap.term

      FROM grades g
      JOIN course_sections cs ON cs.id = g.section_id
      JOIN courses c ON c.id = cs.course_id
      LEFT JOIN departments d ON d.id = c.department_id
      LEFT JOIN users student ON student.id = g.student_id
      LEFT JOIN users teacher
        ON teacher.id = COALESCE(cs.teacher_id, c.teacher_id)
      LEFT JOIN academic_periods ap
        ON ap.id = cs.academic_period_id

      WHERE COALESCE(c.faculty_id, d.faculty_id) = $1
      ORDER BY g.created_at DESC
      LIMIT 300
    `, [facultyId]);

    // 4. Results grouped by course and academic period
    const coursesResult = await pool.query(`
      SELECT
        c.id AS course_id,
        c.title AS course_title,
        c.code AS course_code,
        d.name AS department_name,
        cs.group_name,
        ap.academic_year,
        ap.term,

        COUNT(g.id)::int AS total_grade_records,

        COUNT(g.id) FILTER (
          WHERE g.is_published IS TRUE
        )::int AS published_results,

        COUNT(g.id) FILTER (
          WHERE g.is_published IS NOT TRUE
        )::int AS unpublished_results,

        ROUND(AVG(g.gpa_points), 2) AS average_gpa

      FROM course_sections cs
      JOIN courses c ON c.id = cs.course_id
      LEFT JOIN departments d ON d.id = c.department_id
      LEFT JOIN academic_periods ap
        ON ap.id = cs.academic_period_id
      LEFT JOIN grades g ON g.section_id = cs.id

      WHERE COALESCE(c.faculty_id, d.faculty_id) = $1
      GROUP BY
        c.id, c.title, c.code,
        d.name, cs.id, cs.group_name,
        ap.academic_year, ap.term
      ORDER BY ap.academic_year DESC, c.title, cs.group_name
    `, [facultyId]);

    res.render('dean-grades-results', {
      user: req.session.user,
      faculty,
      overview: overviewResult.rows[0],
      departments: departmentsResult.rows,
      grades: gradesResult.rows,
      courses: coursesResult.rows
    });

  } catch (err) {
    console.error('Dean Grades & Results Error:', err);
    res.status(500).send('Grades & Results Error: ' + err.message);
  }
});


// ============================================================
// DEAN — COURSE ALLOCATION EVALUATION (READ ONLY)
// Department Heads manage allocations.
// Admin manages teacher accounts.
// Dean monitors and evaluates existing allocations.
// ============================================================

app.get('/sis/dean/course-allocation', requireRole('dean'), async (req, res) => {
  try {
    const faculty = await getDeanAcademicFaculty(req.session.user.id);

    if (!faculty) {
      req.flash('error', 'No faculty is assigned to your Dean account.');
      return res.redirect('/sis/dean');
    }

    const [departmentsRes, allocationsRes] = await Promise.all([

      // Department-level allocation overview
      pool.query(`
        SELECT
          d.id,
          d.name,
          COUNT(DISTINCT c.id)::int AS course_count,

          COUNT(DISTINCT c.id) FILTER (
            WHERE c.teacher_id IS NOT NULL
               OR EXISTS (
                 SELECT 1
                 FROM course_sections sx
                 WHERE sx.course_id = c.id
                   AND sx.teacher_id IS NOT NULL
               )
          )::int AS assigned_course_count,

          COUNT(DISTINCT c.id) FILTER (
            WHERE c.teacher_id IS NULL
              AND NOT EXISTS (
                SELECT 1
                FROM course_sections sx
                WHERE sx.course_id = c.id
                  AND sx.teacher_id IS NOT NULL
              )
          )::int AS unassigned_course_count,

          (
            SELECT COUNT(DISTINCT assigned.teacher_id)::int
            FROM (
              SELECT c2.teacher_id
              FROM courses c2
              WHERE c2.department_id = d.id
                AND c2.faculty_id = $1
                AND c2.teacher_id IS NOT NULL

              UNION

              SELECT sx.teacher_id
              FROM courses c2
              JOIN course_sections sx ON sx.course_id = c2.id
              WHERE c2.department_id = d.id
                AND c2.faculty_id = $1
                AND sx.teacher_id IS NOT NULL
            ) assigned
          ) AS lecturer_count

        FROM departments d
        LEFT JOIN courses c
          ON c.department_id = d.id
         AND c.faculty_id = $1
        WHERE d.faculty_id = $1
        GROUP BY d.id, d.name
        ORDER BY d.name
      `, [faculty.id]),

      // Real course-to-lecturer assignments.
      // UNION removes duplicate course/teacher assignments.
      pool.query(`
        SELECT
          d.id AS department_id,
          d.name AS department_name,
          c.id AS course_id,
          c.code AS course_code,
          c.title AS course_title,
          c.credits,

          u.id AS staff_id,
          u.full_name AS teacher_name,
          u.email AS teacher_email,

          COALESCE(
            STRING_AGG(DISTINCT s.group_name, ', ')
              FILTER (WHERE s.group_name IS NOT NULL),
            'Course-level assignment'
          ) AS teaching_groups,

          COUNT(DISTINCT s.id)::int AS section_count

        FROM courses c

        LEFT JOIN departments d
          ON d.id = c.department_id

        LEFT JOIN LATERAL (
          SELECT c.teacher_id AS teacher_id
          WHERE c.teacher_id IS NOT NULL

          UNION

          SELECT sx.teacher_id
          FROM course_sections sx
          WHERE sx.course_id = c.id
            AND sx.teacher_id IS NOT NULL
        ) assigned ON TRUE

        LEFT JOIN users u
          ON u.id = assigned.teacher_id

        LEFT JOIN course_sections s
          ON s.course_id = c.id
         AND s.teacher_id = assigned.teacher_id

        WHERE c.faculty_id = $1

        GROUP BY
          d.id, d.name,
          c.id, c.code, c.title, c.credits,
          u.id, u.full_name, u.email

        ORDER BY
          d.name NULLS LAST,
          c.code,
          u.full_name NULLS LAST
      `, [faculty.id])
    ]);

    const departments = departmentsRes.rows;
    const allocations = allocationsRes.rows;

    const totalCourses = departments.reduce(
      (sum, d) => sum + Number(d.course_count || 0), 0
    );

    const assignedCourses = departments.reduce(
      (sum, d) => sum + Number(d.assigned_course_count || 0), 0
    );

    const unassignedCourses = departments.reduce(
      (sum, d) => sum + Number(d.unassigned_course_count || 0), 0
    );

    const lecturerIds = new Set(
      allocations
        .filter(a => a.staff_id != null)
        .map(a => String(a.staff_id))
    );

    const stats = {
      departmentCount: departments.length,
      totalCourses,
      assignedCourses,
      unassignedCourses,
      lecturerCount: lecturerIds.size
    };

    res.render('dean-course-allocation', {
      user: req.session.user,
      faculty,
      departments,
      allocations,
      stats
    });

  } catch (err) {
    console.error('Dean Course Allocation Error:', err);
    res.status(500).send('Course Allocation Error: ' + err.message);
  }
});




// ============================================================
// DEAN — CLASS TIMETABLE OVERSIGHT (READ ONLY)
// Department Heads remain responsible for timetable management.
// ============================================================

app.get('/sis/dean/class-timetables', requireRole('dean'), async (req, res) => {
  try {
    const faculty = await getDeanAcademicFaculty(req.session.user.id);

    if (!faculty) {
      req.flash('error', 'No faculty is assigned to your Dean account.');
      return res.redirect('/sis/dean');
    }

    const [departmentsRes, sectionsRes] = await Promise.all([
      pool.query(`
        SELECT
          d.id,
          d.name,
          COUNT(DISTINCT c.id)::int AS course_count,
          COUNT(DISTINCT s.id)::int AS section_count,
          COUNT(DISTINCT s.id) FILTER (
            WHERE s.day_of_week IS NOT NULL
              AND BTRIM(s.day_of_week::text) <> ''
              AND s.start_time IS NOT NULL
              AND s.end_time IS NOT NULL
              AND s.room IS NOT NULL
              AND BTRIM(s.room) <> ''
          )::int AS scheduled_count
        FROM departments d
        LEFT JOIN courses c
          ON c.department_id = d.id
         AND c.faculty_id = $1
        LEFT JOIN course_sections s
          ON s.course_id = c.id
        WHERE d.faculty_id = $1
        GROUP BY d.id, d.name
        ORDER BY d.name
      `, [faculty.id]),

      pool.query(`
        SELECT
          s.id AS section_id,
          s.course_id,
          s.group_name,
          s.day_of_week,
          s.start_time,
          s.end_time,
          s.room,
          s.max_capacity,
          c.code AS course_code,
          c.title AS course_title,
          d.id AS department_id,
          COALESCE(d.name, 'Unassigned Department') AS department_name,
          u.full_name AS teacher_name
        FROM course_sections s
        JOIN courses c
          ON c.id = s.course_id
        LEFT JOIN departments d
          ON d.id = c.department_id
        LEFT JOIN users u
          ON u.id = s.teacher_id
        WHERE c.faculty_id = $1
        ORDER BY
          CASE LOWER(COALESCE(s.day_of_week::text, ''))
            WHEN 'monday' THEN 1
            WHEN 'tuesday' THEN 2
            WHEN 'wednesday' THEN 3
            WHEN 'thursday' THEN 4
            WHEN 'friday' THEN 5
            WHEN 'saturday' THEN 6
            WHEN 'sunday' THEN 7
            ELSE 8
          END,
          s.start_time NULLS LAST,
          d.name NULLS LAST,
          c.code,
          s.group_name
      `, [faculty.id])
    ]);

    const departments = departmentsRes.rows;
    const sections = sectionsRes.rows;

    const totalSections = departments.reduce(
      (total, department) => total + Number(department.section_count || 0),
      0
    );

    const scheduledSections = departments.reduce(
      (total, department) => total + Number(department.scheduled_count || 0),
      0
    );

    const incompleteSections = totalSections - scheduledSections;

    const departmentsWithSchedules = departments.filter(
      department => Number(department.scheduled_count || 0) > 0
    ).length;

    const stats = {
      departmentCount: departments.length,
      totalSections,
      scheduledSections,
      incompleteSections,
      departmentsWithSchedules
    };

    res.render('dean-class-timetables', {
      user: req.session.user,
      faculty,
      departments,
      sections,
      stats
    });

  } catch (err) {
    console.error('Dean Class Timetables Error:', err);
    res.status(500).send('Class Timetables Error: ' + err.message);
  }
});


// Create a curriculum entry for a department in this Dean's faculty.
app.post('/sis/dean/courses-curriculum/curriculum/new', requireRole('dean'), async (req, res) => {
  try {
    const faculty = await getDeanAcademicFaculty(req.session.user.id);
    if (!faculty) {
      req.flash('error', 'No faculty is assigned to your account.');
      return res.redirect('/sis/dean');
    }

    const {
      department_id, program_level, semester, semester_number,
      course_code, course_name, credits, type, accreditation
    } = req.body;

    const deptId = Number(department_id);
    const semesterNo = Number(semester_number);
    const creditValue = Number(credits);

    if (
      !Number.isInteger(deptId) ||
      !Number.isInteger(semesterNo) || semesterNo < 1 ||
      !Number.isInteger(creditValue) || creditValue < 0 ||
      !String(course_code || '').trim() ||
      !String(course_name || '').trim() ||
      !String(program_level || '').trim() ||
      !String(semester || '').trim() ||
      !String(type || '').trim()
    ) {
      req.flash('error', 'Complete all required fields with valid values.');
      return res.redirect('/sis/dean/courses-curriculum');
    }

    const departmentCheck = await pool.query(`
      SELECT id FROM departments
      WHERE id = $1 AND faculty_id = $2
    `, [deptId, faculty.id]);

    if (!departmentCheck.rows.length) {
      req.flash('error', 'You cannot add curriculum to a department outside your faculty.');
      return res.redirect('/sis/dean/courses-curriculum');
    }

    await pool.query(`
      INSERT INTO curriculum
        (department_id, program_level, semester, semester_number,
         course_code, course_name, credits, type, accreditation)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
    `, [
      deptId,
      String(program_level).trim(),
      String(semester).trim(),
      semesterNo,
      String(course_code).trim(),
      String(course_name).trim(),
      creditValue,
      String(type).trim(),
      accreditation ? String(accreditation).trim() : null
    ]);

    req.flash('success', 'Curriculum entry created successfully.');
  } catch (err) {
    console.error('Create Curriculum Error:', err);
    req.flash('error', 'Could not create curriculum entry: ' + err.message);
  }

  res.redirect('/sis/dean/courses-curriculum');
});


// Update a curriculum entry belonging to this Dean's faculty.
app.post('/sis/dean/courses-curriculum/curriculum/:id/edit', requireRole('dean'), async (req, res) => {
  try {
    const faculty = await getDeanAcademicFaculty(req.session.user.id);
    if (!faculty) {
      req.flash('error', 'No faculty is assigned to your account.');
      return res.redirect('/sis/dean');
    }

    const id = Number(req.params.id);
    const deptId = Number(req.body.department_id);
    const semesterNo = Number(req.body.semester_number);
    const creditValue = Number(req.body.credits);

    if (
      !Number.isInteger(id) ||
      !Number.isInteger(deptId) ||
      !Number.isInteger(semesterNo) || semesterNo < 1 ||
      !Number.isInteger(creditValue) || creditValue < 0 ||
      !String(req.body.course_code || '').trim() ||
      !String(req.body.course_name || '').trim() ||
      !String(req.body.program_level || '').trim() ||
      !String(req.body.semester || '').trim() ||
      !String(req.body.type || '').trim()
    ) {
      req.flash('error', 'Invalid curriculum information. Check the required fields.');
      return res.redirect('/sis/dean/courses-curriculum');
    }

    const result = await pool.query(`
      UPDATE curriculum
      SET department_id = $1,
          program_level = $2,
          semester = $3,
          semester_number = $4,
          course_code = $5,
          course_name = $6,
          credits = $7,
          type = $8,
          accreditation = $9
      WHERE id = $10
        AND department_id IN (
          SELECT id FROM departments WHERE faculty_id = $11
        )
        AND $1 IN (
          SELECT id FROM departments WHERE faculty_id = $11
        )
      RETURNING id
    `, [
      deptId,
      String(req.body.program_level).trim(),
      String(req.body.semester).trim(),
      semesterNo,
      String(req.body.course_code).trim(),
      String(req.body.course_name).trim(),
      creditValue,
      String(req.body.type).trim(),
      req.body.accreditation ? String(req.body.accreditation).trim() : null,
      id,
      faculty.id
    ]);

    if (!result.rows.length) {
      req.flash('error', 'Curriculum entry not found or outside your faculty.');
    } else {
      req.flash('success', 'Curriculum entry updated successfully.');
    }
  } catch (err) {
    console.error('Update Curriculum Error:', err);
    req.flash('error', 'Could not update curriculum entry: ' + err.message);
  }

  res.redirect('/sis/dean/courses-curriculum');
});


// Delete a curriculum entry belonging to this Dean's faculty.
app.post('/sis/dean/courses-curriculum/curriculum/:id/delete', requireRole('dean'), async (req, res) => {
  try {
    const faculty = await getDeanAcademicFaculty(req.session.user.id);
    if (!faculty) {
      req.flash('error', 'No faculty is assigned to your account.');
      return res.redirect('/sis/dean');
    }

    const result = await pool.query(`
      DELETE FROM curriculum
      WHERE id = $1
        AND department_id IN (
          SELECT id FROM departments WHERE faculty_id = $2
        )
      RETURNING id
    `, [Number(req.params.id), faculty.id]);

    req.flash(
      result.rows.length ? 'success' : 'error',
      result.rows.length
        ? 'Curriculum entry deleted.'
        : 'Curriculum entry not found or outside your faculty.'
    );
  } catch (err) {
    console.error('Delete Curriculum Error:', err);
    req.flash('error', 'Could not delete curriculum entry: ' + err.message);
  }

  res.redirect('/sis/dean/courses-curriculum');
});




// =====================================================
// LUXMIND SIS - STUDENT MESSAGES
// =====================================================

// Display messages received by the logged-in student.
app.get('/sis/my/messages', requireRole('student'), async (req, res) => {
  try {
    const studentId = req.session.user.id;

    const result = await pool.query(`
      SELECT
        m.*,
        sender.full_name AS sender_name,
        recipient.full_name AS recipient_name,
        CASE WHEN m.sender_id = $1 THEN 'sent' ELSE 'received' END AS direction
      FROM messages m
      JOIN users sender ON sender.id = m.sender_id
      JOIN users recipient ON recipient.id = m.receiver_id
      WHERE m.sender_id = $1 OR m.receiver_id = $1
      ORDER BY m.created_at DESC, m.id DESC
    `, [studentId]);

    // Mark received messages as read.
    await pool.query(`
      UPDATE messages
SET is_read = 1
WHERE receiver_id = $1
  AND is_read = 0
    `, [studentId]);

    res.render('student-messages', {
      inbox: result.rows
    });

  } catch (err) {
    console.error('Student Messages Error:', err);
    req.flash('error', 'Unable to load your messages.');
    res.redirect('/sis/my');
  }
});


// Allow a student to reply to a teacher who previously
// sent that student a message.
app.post('/sis/my/messages/reply', requireRole('student'), async (req, res) => {
  try {
    const studentId = req.session.user.id;
    const senderId = Number(req.body.receiver_id);
    const subject = String(req.body.subject || '').trim();
    const body = String(req.body.body || '').trim();

    if (!Number.isInteger(senderId) || senderId <= 0 || !body) {
      req.flash('error', 'Please enter a valid reply.');
      return res.redirect('/sis/my/messages');
    }

    // Verify that this sender previously messaged this student.
    const original = await pool.query(`
      SELECT id
      FROM messages
      WHERE sender_id = $1
        AND receiver_id = $2
        AND subject = $3
      LIMIT 1
    `, [senderId, studentId, subject]);

    if (!original.rows.length) {
      req.flash('error', 'You cannot reply to this conversation.');
      return res.redirect('/sis/my/messages');
    }

    await pool.query(`
      INSERT INTO messages
        (sender_id, receiver_id, subject, body, is_read, created_at)
      VALUES ($1, $2, $3, $4, 0, NOW())
    `, [studentId, senderId, subject, body]);

    req.flash('success', 'Your reply was sent successfully.');
    res.redirect('/sis/my/messages');

  } catch (err) {
    console.error('Student Message Reply Error:', err);
    req.flash('error', 'Unable to send your reply.');
    res.redirect('/sis/my/messages');
  }
});


// ============================================
// --- STUDENT CONTACT INFORMATION ---
// ============================================

app.get('/sis/my/profile', requireRole('student'), async (req, res) => {
  try {
    const profileRes = await pool.query(`
      SELECT
        u.full_name,
        u.username,
        u.email,
        sp.admission_number,
        sp.class_level,
        sp.current_semester,
        sp.phone,
        sp.home_address,
        sp.guardian_name,
        sp.guardian_phone,
        sp.guardian_relationship,
        adv.full_name AS advisor_name
      FROM users u
      LEFT JOIN student_profiles sp ON sp.user_id = u.id
      LEFT JOIN users adv ON adv.id = sp.advisor_id
      WHERE u.id = $1
    `, [req.session.user.id]);

    if (profileRes.rows.length === 0) {
      return res.redirect('/sis/my');
    }

    res.render('my-profile', {
      user: req.session.user,
      profile: profileRes.rows[0]
    });

  } catch (err) {
    console.error('Contact information loading error:', err);
    res.status(500).send('Unable to load contact information.');
  }
});

app.post('/sis/my/profile/update', requireRole('student'), async (req, res) => {
  const {
    phone,
    home_address,
    guardian_name,
    guardian_phone,
    guardian_relationship
  } = req.body;

  try {
    await pool.query(`
      UPDATE student_profiles
      SET
        phone = $1,
        home_address = $2,
        guardian_name = $3,
        guardian_phone = $4,
        guardian_relationship = $5
      WHERE user_id = $6
    `, [
      phone,
      home_address,
      guardian_name,
      guardian_phone,
      guardian_relationship,
      req.session.user.id
    ]);

    req.flash('success', 'Contact information updated successfully.');
    res.redirect('/sis/my/profile');

  } catch (err) {
    console.error('Contact information update error:', err);
    res.status(500).send('Unable to update contact information.');
  }
});




// International Office dashboard
app.get('/sis/intl', (req, res) => {
  if (!req.session.user) {
    return res.redirect('/login');
  }

  const user = req.session.user;

  if (!['intl_officer', 'admin'].includes(user.role)) {
    return res.status(403).send('Access denied.');
  }

  const teamName = user.intl_team || 'Unassigned';
  const intlRole = user.intl_role || 'officer';
  const isOverallDirector =
    user.role === 'admin' ||
    intlRole === 'director' ||
    teamName === 'All Teams';

  return res.render('intl-dashboard', {
    user,
    teamName,
    intlRole,
    isOverallDirector,
    greeting: 'Welcome',
    flash: res.locals.flash || { success: [], error: [] },
    stats: { mine: 0, shared: 0 },
    totalRed: 0,
    showVisa: true,
    showAdmissions: true,
    showGeneral: true,
    c: {
      passports_overdue: 0,
      permits_expired: 0,
      permits_expiring: 0,
      insurance_missing: 0
    },
    sidebarCounts: { new_applications: 0 },
    myTickets: [],
    sharedTickets: []
  });
});

// ============================================
// AZURE COURSE MATERIALS STORAGE
// ============================================
const { BlobServiceClient } = require('@azure/storage-blob');
const { ManagedIdentityCredential } = require('@azure/identity');

const courseMaterialsBlobService = new BlobServiceClient(
  'https://luxmindsisfiles.blob.core.windows.net',
  new ManagedIdentityCredential()
);
const courseMaterialsContainer =
  courseMaterialsBlobService.getContainerClient('course-materials');

const courseMaterialMimeTypes = {
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain'
};

function courseMaterialExtension(filename) {
  return String(filename || '').split('.').pop().toLowerCase();
}

function validCourseMaterialFile(file, allowedExtensions) {
  if (!file || !file.buffer || !file.originalname) return false;
  const ext = courseMaterialExtension(file.originalname);
  return allowedExtensions.includes(ext) &&
    courseMaterialMimeTypes[ext] === file.mimetype;
}

function safeCourseMaterialFilename(filename) {
  return String(filename || 'download')
    .replace(/[\\r\\n"]/g, '_')
    .replace(/[^\w.\- ()]/g, '_')
    .slice(0, 180);
}

async function sendCourseMaterialDownload(res, blobPath, filename, mimeType) {
  try {
    const blob = courseMaterialsContainer.getBlobClient(blobPath);
    const exists = await blob.exists();

    if (!exists) {
      return res.status(404).send('The requested file was not found.');
    }

    const download = await blob.downloadToBuffer();
    res.setHeader('Content-Type', mimeType || 'application/octet-stream');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${safeCourseMaterialFilename(filename)}"`
    );
    res.setHeader('Content-Length', download.length);
    res.setHeader('Cache-Control', 'private, no-store');
    return res.send(download);
  } catch (err) {
    console.error('Course material download error:', err);
    if (!res.headersSent) {
      return res.status(500).send('Unable to download this course material.');
    }
  }
}

async function getTeacherCourseSection(sectionId, teacherId) {
  const result = await pool.query(`
    SELECT s.id, s.course_id, s.teacher_id, s.group_name,
           s.midterm_weight, s.final_weight, s.weights_locked,
           s.moodle_url, c.code, c.title, c.credits,
           (
             SELECT COUNT(*)
             FROM enrollments e
             WHERE e.section_id = s.id
               AND COALESCE(e.status, '') <> 'withdrawn'
           ) AS student_count
    FROM course_sections s
    JOIN courses c ON c.id = s.course_id
    WHERE s.id = $1 AND s.teacher_id = $2
    LIMIT 1
  `, [sectionId, teacherId]);

  return result.rows[0] || null;
}

// ============================================
// TEACHER COURSE MATERIALS HUB
// ============================================
app.get('/sis/faculty/course-materials',
  requireRole('teacher', 'advisor'),
  async (req, res) => {
    try {
      const result = await pool.query(`
        SELECT
          s.id AS section_id,
          s.group_name,
          s.moodle_url,
          c.code,
          c.title,
          c.credits,
          (
            SELECT COUNT(*)
            FROM enrollments e
            WHERE e.section_id = s.id
              AND COALESCE(e.status, '') <> 'withdrawn'
          ) AS student_count,
          EXISTS (
            SELECT 1 FROM syllabus_versions sv
            WHERE sv.section_id = s.id AND sv.is_current = true
          ) AS has_syllabus
        FROM course_sections s
        JOIN courses c ON c.id = s.course_id
        WHERE s.teacher_id = $1
        ORDER BY c.code, s.group_name
      `, [req.session.user.id]);

      const sections = result.rows;
      const stats = {
        total: sections.length,
        withSyllabus: sections.filter(x => x.has_syllabus).length,
        withMoodle: sections.filter(x => !!x.moodle_url).length,
        needsAttention: sections.filter(x => !x.has_syllabus || !x.moodle_url).length
      };

      res.render('faculty-course-materials-hub', {
        user: req.session.user,
        sections,
        stats,
        lang: res.locals.lang || {},
        locale: res.locals.locale || 'en'
      });
    } catch (err) {
      console.error('Faculty materials hub error:', err);
      res.status(500).send('Unable to load course materials.');
    }
  }
);

// ============================================
// TEACHER COURSE MATERIALS DETAIL
// ============================================
app.get('/sis/faculty/course-materials/:section_id',
  requireRole('teacher', 'advisor'),
  async (req, res) => {
    const sectionId = Number(req.params.section_id);

    if (!Number.isInteger(sectionId) || sectionId <= 0) {
      return res.status(400).send('Invalid section.');
    }

    try {
      const section = await getTeacherCourseSection(
        sectionId, req.session.user.id
      );

      if (!section) {
        return res.status(404).send('Course section not found.');
      }

      const [syllabusResult, notesResult, auditResult] = await Promise.all([
        pool.query(`
          SELECT id, version_number, file_name, file_url, file_size,
                 file_type, uploaded_at, is_current
          FROM syllabus_versions
          WHERE section_id = $1
          ORDER BY version_number DESC
        `, [sectionId]),

        pool.query(`
          SELECT id, week_number, title, description, file_name,
                 file_url, file_type, file_size, uploaded_at
          FROM course_materials
          WHERE section_id = $1
          ORDER BY week_number, uploaded_at DESC
        `, [sectionId]),

        pool.query(`
          SELECT old_midterm, old_final, new_midterm, new_final,
                 reason, changed_at
          FROM weight_audit_log
          WHERE section_id = $1
          ORDER BY changed_at DESC
          LIMIT 10
        `, [sectionId])
      ]);

      const notesByWeek = {};
      for (let week = 1; week <= 14; week++) notesByWeek[week] = [];
      for (const note of notesResult.rows) {
        if (notesByWeek[note.week_number]) {
          notesByWeek[note.week_number].push(note);
        }
      }

      res.render('faculty-materials-detail', {
        user: req.session.user,
        section,
        syllabus: syllabusResult.rows,
        notesByWeek,
        weightAudit: auditResult.rows,
        flash: {
          success: req.flash('success'),
          error: req.flash('error')
        }
      });
    } catch (err) {
      console.error('Faculty materials detail error:', err);
      res.status(500).send('Unable to load this section’s materials.');
    }
  }
);

// ============================================
// UPLOAD A NEW SYLLABUS VERSION
// ============================================
app.post('/sis/faculty/course-materials/:section_id/syllabus',
  requireRole('teacher', 'advisor'),
  upload.single('syllabus'),
  async (req, res) => {
    const sectionId = Number(req.params.section_id);
    const teacherId = req.session.user.id;
    let uploadedBlobPath = null;

    try {
      if (!Number.isInteger(sectionId) || sectionId <= 0) {
        return res.status(400).send('Invalid section.');
      }

      const section = await getTeacherCourseSection(sectionId, teacherId);
      if (!section) return res.status(404).send('Course section not found.');

      if (!validCourseMaterialFile(req.file, ['pdf', 'doc', 'docx'])) {
        req.flash('error', 'Choose a valid PDF, DOC, or DOCX syllabus file.');
        return res.redirect(`/sis/faculty/course-materials/${sectionId}`);
      }

      const ext = courseMaterialExtension(req.file.originalname);
      uploadedBlobPath =
        `${teacherId}/${sectionId}/syllabus/${Date.now()}-${require('crypto').randomBytes(8).toString('hex')}.${ext}`;

      await courseMaterialsContainer.getBlockBlobClient(uploadedBlobPath).uploadData(
        req.file.buffer,
        {
          blobHTTPHeaders: {
            blobContentType: courseMaterialMimeTypes[ext]
          }
        }
      );

      const client = await pool.connect();
      try {
        await client.query('BEGIN');

        await client.query(
          'SELECT id FROM course_sections WHERE id = $1 AND teacher_id = $2 FOR UPDATE',
          [sectionId, teacherId]
        );

        const versionResult = await client.query(`
          SELECT COALESCE(MAX(version_number), 0) + 1 AS next_version
          FROM syllabus_versions
          WHERE section_id = $1
        `, [sectionId]);

        await client.query(
          'UPDATE syllabus_versions SET is_current = false WHERE section_id = $1',
          [sectionId]
        );

        await client.query(`
          INSERT INTO syllabus_versions (
            course_id, version_number, file_name, file_url, file_size,
            uploaded_by, uploaded_at, is_current, section_id, file_type
          )
          VALUES ($1, $2, $3, $4, $5, $6, NOW(), true, $7, $8)
        `, [
          section.course_id,
          versionResult.rows[0].next_version,
          req.file.originalname,
          uploadedBlobPath,
          req.file.size,
          teacherId,
          sectionId,
          courseMaterialMimeTypes[ext]
        ]);

        await client.query('COMMIT');
      } catch (dbErr) {
        await client.query('ROLLBACK');
        throw dbErr;
      } finally {
        client.release();
      }

      req.flash('success', 'Syllabus uploaded successfully. A new version has been created.');
      return res.redirect(`/sis/faculty/course-materials/${sectionId}`);
    } catch (err) {
      if (uploadedBlobPath) {
        try {
          await courseMaterialsContainer.getBlobClient(uploadedBlobPath).deleteIfExists();
        } catch (cleanupErr) {
          console.error('Syllabus blob cleanup error:', cleanupErr);
        }
      }
      console.error('Syllabus upload error:', err);
      req.flash('error', 'Syllabus upload failed. Please try again.');
      return res.redirect(`/sis/faculty/course-materials/${sectionId}`);
    }
  }
);

// ============================================
// UPLOAD LECTURE NOTES / SLIDES
// ============================================
app.post('/sis/faculty/course-materials/:section_id/notes',
  requireRole('teacher', 'advisor'),
  upload.single('material'),
  async (req, res) => {
    const sectionId = Number(req.params.section_id);
    const teacherId = req.session.user.id;
    let uploadedBlobPath = null;

    try {
      if (!Number.isInteger(sectionId) || sectionId <= 0) {
        return res.status(400).send('Invalid section.');
      }

      const section = await getTeacherCourseSection(sectionId, teacherId);
      if (!section) return res.status(404).send('Course section not found.');

      const week = Number(req.body.week_number);
      const title = String(req.body.title || '').trim();

      if (!Number.isInteger(week) || week < 1 || week > 14 || !title || title.length > 180) {
        req.flash('error', 'Enter a valid week number and a title of up to 180 characters.');
        return res.redirect(`/sis/faculty/course-materials/${sectionId}`);
      }

      if (!validCourseMaterialFile(req.file, ['pdf', 'doc', 'docx', 'ppt', 'pptx', 'txt'])) {
        req.flash('error', 'Choose a supported PDF, Word, PowerPoint, or TXT file.');
        return res.redirect(`/sis/faculty/course-materials/${sectionId}`);
      }

      const ext = courseMaterialExtension(req.file.originalname);
      uploadedBlobPath =
        `${teacherId}/${sectionId}/notes/${Date.now()}-${require('crypto').randomBytes(8).toString('hex')}.${ext}`;

      await courseMaterialsContainer.getBlockBlobClient(uploadedBlobPath).uploadData(
        req.file.buffer,
        {
          blobHTTPHeaders: {
            blobContentType: courseMaterialMimeTypes[ext]
          }
        }
      );

      await pool.query(`
        INSERT INTO course_materials (
          section_id, week_number, title, description, file_name,
          file_url, file_type, file_size, uploaded_by, uploaded_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW())
      `, [
        sectionId,
        week,
        title,
        String(req.body.description || '').trim(),
        req.file.originalname,
        uploadedBlobPath,
        courseMaterialMimeTypes[ext],
        req.file.size,
        teacherId
      ]);

      req.flash('success', 'Lecture material uploaded successfully.');
      return res.redirect(`/sis/faculty/course-materials/${sectionId}`);
    } catch (err) {
      if (uploadedBlobPath) {
        try {
          await courseMaterialsContainer.getBlobClient(uploadedBlobPath).deleteIfExists();
        } catch (cleanupErr) {
          console.error('Lecture material blob cleanup error:', cleanupErr);
        }
      }
      console.error('Lecture material upload error:', err);
      req.flash('error', 'Lecture material upload failed. Please try again.');
      return res.redirect(`/sis/faculty/course-materials/${sectionId}`);
    }
  }
);

// ============================================
// SAVE SECTION MOODLE LINK
// ============================================
app.post('/sis/faculty/course-materials/:section_id/moodle',
  requireRole('teacher', 'advisor'),
  async (req, res) => {
    const sectionId = Number(req.params.section_id);

    try {
      const section = await getTeacherCourseSection(
        sectionId, req.session.user.id
      );

      if (!section) return res.status(404).send('Course section not found.');

      let parsedUrl;
      try {
        parsedUrl = new URL(String(req.body.moodle_url || '').trim());
      } catch {
        req.flash('error', 'Enter a valid Moodle URL.');
        return res.redirect(`/sis/faculty/course-materials/${sectionId}`);
      }

      if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
        req.flash('error', 'Moodle links must use HTTP or HTTPS.');
        return res.redirect(`/sis/faculty/course-materials/${sectionId}`);
      }

      await pool.query(
        'UPDATE course_sections SET moodle_url = $1 WHERE id = $2 AND teacher_id = $3',
        [parsedUrl.toString(), sectionId, req.session.user.id]
      );

      req.flash('success', 'Moodle link saved successfully.');
      return res.redirect(`/sis/faculty/course-materials/${sectionId}`);
    } catch (err) {
      console.error('Moodle link update error:', err);
      req.flash('error', 'Unable to save the Moodle link.');
      return res.redirect(`/sis/faculty/course-materials/${sectionId}`);
    }
  }
);

// ============================================
// UPDATE COURSE WEIGHTS (BEFORE FIRST GRADE SAVE)
// ============================================
app.post('/sis/faculty/course-materials/:section_id/weights',
  requireRole('teacher', 'advisor'),
  async (req, res) => {
    const sectionId = Number(req.params.section_id);
    const midterm = Number(req.body.midterm_weight);
    const finalWeight = Number(req.body.final_weight);
    const reason = String(req.body.reason || '').trim();

    if (!Number.isInteger(sectionId) || sectionId <= 0) {
      return res.status(400).send('Invalid section.');
    }

    if (
      !Number.isInteger(midterm) || !Number.isInteger(finalWeight) ||
      midterm < 0 || midterm > 100 ||
      finalWeight < 0 || finalWeight > 100 ||
      midterm + finalWeight !== 100
    ) {
      req.flash('error', 'Midterm and final weights must be between 0 and 100 and add up to 100%.');
      return res.redirect(`/sis/faculty/course-materials/${sectionId}`);
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const currentResult = await client.query(`
        SELECT midterm_weight, final_weight, weights_locked
        FROM course_sections
        WHERE id = $1 AND teacher_id = $2
        FOR UPDATE
      `, [sectionId, req.session.user.id]);

      if (!currentResult.rows.length) {
        await client.query('ROLLBACK');
        return res.status(404).send('Course section not found.');
      }

      const current = currentResult.rows[0];

      if (current.weights_locked) {
        await client.query('ROLLBACK');
        req.flash('error', 'Course weights are locked because grades have already been saved.');
        return res.redirect(`/sis/faculty/course-materials/${sectionId}`);
      }

      await client.query(`
        UPDATE course_sections
        SET midterm_weight = $1, final_weight = $2
        WHERE id = $3 AND teacher_id = $4
      `, [midterm, finalWeight, sectionId, req.session.user.id]);

      await client.query(`
        INSERT INTO weight_audit_log (
          section_id, changed_by, changed_at,
          old_midterm, old_final, new_midterm, new_final, reason
        )
        VALUES ($1, $2, NOW(), $3, $4, $5, $6, $7)
      `, [
        sectionId,
        req.session.user.id,
        current.midterm_weight,
        current.final_weight,
        midterm,
        finalWeight,
        reason || 'Updated by course instructor'
      ]);

      await client.query('COMMIT');
      req.flash('success', 'Course weights updated successfully.');
      return res.redirect(`/sis/faculty/course-materials/${sectionId}`);
    } catch (err) {
      await client.query('ROLLBACK');
      console.error('Course weights update error:', err);
      req.flash('error', 'Unable to update course weights.');
      return res.redirect(`/sis/faculty/course-materials/${sectionId}`);
    } finally {
      client.release();
    }
  }
);

// ============================================
// TEACHER AUTHENTICATED FILE DOWNLOADS
// ============================================
app.get('/sis/faculty/course-materials/:section_id/syllabus/:id/download',
  requireRole('teacher', 'advisor'),
  async (req, res) => {
    try {
      const section = await getTeacherCourseSection(
        Number(req.params.section_id), req.session.user.id
      );
      if (!section) return res.status(404).send('Course section not found.');

      const result = await pool.query(`
        SELECT file_url, file_name, file_type
        FROM syllabus_versions
        WHERE id = $1 AND section_id = $2
      `, [req.params.id, section.id]);

      if (!result.rows.length) return res.status(404).send('Syllabus not found.');
      const file = result.rows[0];

      return sendCourseMaterialDownload(
        res, file.file_url, file.file_name, file.file_type
      );
    } catch (err) {
      console.error('Teacher syllabus download error:', err);
      return res.status(500).send('Unable to download syllabus.');
    }
  }
);

app.get('/sis/faculty/course-materials/:section_id/notes/:id/download',
  requireRole('teacher', 'advisor'),
  async (req, res) => {
    try {
      const section = await getTeacherCourseSection(
        Number(req.params.section_id), req.session.user.id
      );
      if (!section) return res.status(404).send('Course section not found.');

      const result = await pool.query(`
        SELECT file_url, file_name, file_type
        FROM course_materials
        WHERE id = $1 AND section_id = $2
      `, [req.params.id, section.id]);

      if (!result.rows.length) return res.status(404).send('Material not found.');
      const file = result.rows[0];

      return sendCourseMaterialDownload(
        res, file.file_url, file.file_name, file.file_type
      );
    } catch (err) {
      console.error('Teacher lecture material download error:', err);
      return res.status(500).send('Unable to download lecture material.');
    }
  }
);

// ============================================
// STUDENT AUTHENTICATED FILE DOWNLOADS
// ============================================
app.get('/sis/my/materials/:section_id/syllabus/:id/download',
  requireRole('student'),
  async (req, res) => {
    try {
      const result = await pool.query(`
        SELECT sv.file_url, sv.file_name, sv.file_type
        FROM syllabus_versions sv
        JOIN enrollments e ON e.section_id = sv.section_id
        WHERE sv.id = $1
          AND sv.section_id = $2
          AND sv.is_current = true
          AND e.user_id = $3
          AND COALESCE(e.status, '') <> 'withdrawn'
        LIMIT 1
      `, [req.params.id, req.params.section_id, req.session.user.id]);

      if (!result.rows.length) return res.status(404).send('Syllabus not found.');
      const file = result.rows[0];

      return sendCourseMaterialDownload(
        res, file.file_url, file.file_name, file.file_type
      );
    } catch (err) {
      console.error('Student syllabus download error:', err);
      return res.status(500).send('Unable to download syllabus.');
    }
  }
);

app.get('/sis/my/materials/:section_id/notes/:id/download',
  requireRole('student'),
  async (req, res) => {
    try {
      const result = await pool.query(`
        SELECT cm.file_url, cm.file_name, cm.file_type
        FROM course_materials cm
        JOIN enrollments e ON e.section_id = cm.section_id
        WHERE cm.id = $1
          AND cm.section_id = $2
          AND e.user_id = $3
          AND COALESCE(e.status, '') <> 'withdrawn'
        LIMIT 1
      `, [req.params.id, req.params.section_id, req.session.user.id]);

      if (!result.rows.length) return res.status(404).send('Material not found.');
      const file = result.rows[0];

      return sendCourseMaterialDownload(
        res, file.file_url, file.file_name, file.file_type
      );
    } catch (err) {
      console.error('Student lecture material download error:', err);
      return res.status(500).send('Unable to download lecture material.');
    }
  }
);




// =====================================================
// LUXMIND SIS - RESTORED COMMUNICATION ROUTES
// =====================================================

// -----------------------------------------------------
// TEACHER / ADVISOR PRIVATE MESSAGING
// -----------------------------------------------------
app.get('/sis/faculty/messages', requireRole('teacher', 'advisor'), async (req, res) => {
  try {
    const teacherId = req.session.user.id;

    const inboxRes = await pool.query(`
      SELECT
        m.*,
        sender.full_name AS sender_name,
        recipient.full_name AS recipient_name,
        CASE WHEN m.sender_id = $1 THEN 'sent' ELSE 'received' END AS direction
      FROM messages m
      JOIN users sender ON sender.id = m.sender_id
      JOIN users recipient ON recipient.id = m.receiver_id
      WHERE
        (m.sender_id = $1 AND recipient.role = 'student')
        OR
        (m.receiver_id = $1 AND sender.role = 'student')
      ORDER BY m.created_at DESC, m.id DESC
    `, [teacherId]);

    // Mark incoming faculty messages as read when the inbox is opened.
    await pool.query(`
      UPDATE messages
      SET is_read = 1
      WHERE receiver_id = $1
        AND is_read = 0
    `, [teacherId]);

    const studentsRes = await pool.query(`
      SELECT DISTINCT u.id, u.full_name, c.code, s.group_name
      FROM enrollments e
      JOIN course_sections s ON s.id = e.section_id
      JOIN courses c ON c.id = s.course_id
      JOIN users u ON u.id = e.user_id
      WHERE s.teacher_id = $1
        AND u.role = 'student'
        AND COALESCE(e.status, '') <> 'withdrawn'
      ORDER BY u.full_name
    `, [teacherId]);

    return res.render('faculty-messages', {
      user: req.session.user,
      inbox: inboxRes.rows,
      students: studentsRes.rows,
      greeting: getGreeting()
    });
  } catch (err) {
    console.error('Faculty Messages Error:', err);
    req.flash('error', 'Unable to load faculty messages.');
    return res.redirect('/sis/faculty');
  }
});

app.post('/sis/faculty/messages/send', requireRole('teacher', 'advisor'), async (req, res) => {
  try {
    const senderId = req.session.user.id;
    const receiverId = Number(req.body.receiver_id);
    const subject = String(req.body.subject || '').trim();
    const body = String(req.body.body || '').trim();

    if (!Number.isInteger(receiverId) || receiverId <= 0 ||
        !subject || subject.length > 200 ||
        !body || body.length > 10000) {
      req.flash('error', 'Please provide a valid recipient, subject, and message.');
      return res.redirect('/sis/faculty/messages');
    }

    // Enforce that the recipient is an active student in a section
    // assigned to the logged-in teacher/advisor.
    const eligible = await pool.query(`
      SELECT 1
      FROM enrollments e
      JOIN course_sections s ON s.id = e.section_id
      JOIN users u ON u.id = e.user_id
      WHERE e.user_id = $1
        AND s.teacher_id = $2
        AND u.role = 'student'
        AND COALESCE(e.status, '') <> 'withdrawn'
      LIMIT 1
    `, [receiverId, senderId]);

    if (!eligible.rows.length) {
      req.flash('error', 'You can only message students enrolled in your courses.');
      return res.redirect('/sis/faculty/messages');
    }

    await pool.query(`
      INSERT INTO messages
        (sender_id, receiver_id, subject, body, is_read, created_at)
      VALUES ($1, $2, $3, $4, 0, NOW())
    `, [senderId, receiverId, subject, body]);

    req.flash('success', 'Message sent successfully.');
    return res.redirect('/sis/faculty/messages');
  } catch (err) {
    console.error('Faculty Message Send Error:', err);
    req.flash('error', 'Unable to send your message.');
    return res.redirect('/sis/faculty/messages');
  }
});

// -----------------------------------------------------
// TARGETED ANNOUNCEMENTS - ADMIN / RECTORATE
// -----------------------------------------------------
app.post('/sis/announcements/send-targeted',
  requireRole('rectorate', 'admin'),
  async (req, res) => {
    try {
      const senderId = req.session.user.id;
      const targetRole = String(req.body.target_role || '').trim();
      const title = String(req.body.title || '').trim();
      const message = String(req.body.message || '').trim();
      const redirectTo = String(req.body.redirect_to || '').trim();

      const allowedRoles = ['all', 'student', 'teacher', 'advisor'];
      const allowedRedirects = ['/sis/rectorate-portal', '/sis/admin'];

      if (!allowedRoles.includes(targetRole) ||
          !title || title.length > 200 ||
          !message || message.length > 10000) {
        req.flash('error', 'Please provide a valid announcement.');
        return res.redirect(
          req.session.user.role === 'admin' ? '/sis/admin' : '/sis/rectorate-portal'
        );
      }

      await pool.query(`
        INSERT INTO targeted_announcements
          (sender_id, target_role, title, message)
        VALUES ($1, $2, $3, $4)
      `, [senderId, targetRole, title, message]);

      req.flash('success', 'Targeted announcement sent successfully.');

      const destination = allowedRedirects.includes(redirectTo)
        ? redirectTo
        : (req.session.user.role === 'admin' ? '/sis/admin' : '/sis/rectorate-portal');

      return res.redirect(destination);
    } catch (err) {
      console.error('Targeted Announcement Error:', err);
      req.flash('error', 'Unable to send the targeted announcement.');
      return res.redirect(
        req.session.user.role === 'admin' ? '/sis/admin' : '/sis/rectorate-portal'
      );
    }
  }
);

// -----------------------------------------------------
// UNIVERSITY-WIDE ANNOUNCEMENTS - ADMIN
// -----------------------------------------------------
app.get('/sis/admin/announcements', requireRole('admin'), async (req, res) => {
  try {
    const annRes = await pool.query(`
      SELECT *
      FROM global_announcements
      ORDER BY created_at DESC
    `);

    return res.render('admin-announcements', {
      user: req.session.user,
      announcements: annRes.rows,
      csrfToken: getSessionCsrfToken(req)
    });
  } catch (err) {
    console.error('Admin Announcements Error:', err);
    return res.status(500).send('Unable to load university announcements.');
  }
});

app.post('/sis/admin/announcements/new', requireRole('admin'), async (req, res) => {
  try {
    if (!isValidSessionCsrfToken(req, req.body._csrf)) {
      req.flash('error', 'Your form security token is invalid or expired. Please try again.');
      return res.redirect('/sis/admin/announcements');
    }
    const title = String(req.body.title || '').trim();
    const message = String(req.body.message || '').trim();

    if (!title || title.length > 200 || !message || message.length > 10000) {
      req.flash('error', 'Please provide a valid title and announcement message.');
      return res.redirect('/sis/admin/announcements');
    }

    await institutionalAuthorization.withActorTransaction(
      pool,
      req.session.user,
      async (client, identity) => {
        await institutionalAuthorization.assertInstitutionalPermission(
          client,
          identity.id,
          'communication.broadcast'
        );

        await client.query(
          `INSERT INTO public.global_announcements (title, message)
           VALUES ($1, $2)`,
          [title, message]
        );
      }
    );

    req.flash('success', 'Global announcement posted successfully.');
    return res.redirect('/sis/admin/announcements');
  } catch (err) {
    if (err instanceof institutionalAuthorization.InstitutionalAuthorizationError) {
      req.flash('error', 'You are not authorized to publish university-wide announcements.');
      return res.redirect('/sis/admin/announcements');
    }

    console.error('Admin Global Announcement Error:', err);
    req.flash('error', 'Unable to publish the announcement.');
    return res.redirect('/sis/admin/announcements');
  }
});

// -----------------------------------------------------
// UNIVERSITY-WIDE ANNOUNCEMENTS - AUTHENTICATED READER
// -----------------------------------------------------
app.get('/sis/announcements', requireLogin, async (req, res) => {
  try {
    const annRes = await pool.query(`
      SELECT *
      FROM global_announcements
      ORDER BY created_at DESC
    `);

    await pool.query(`
      UPDATE users
      SET last_announcements_view_at = NOW()
      WHERE id = $1
    `, [req.session.user.id]);

    return res.render('global-announcements', {
      user: req.session.user,
      announcements: annRes.rows
    });
  } catch (err) {
    console.error('Global Announcements Reader Error:', err);
    return res.status(500).send('Unable to load university announcements.');
  }
});

// -----------------------------------------------------

// SHARED EXECUTIVE RECTORATE PORTAL — PORTAL 1
// Scope-aware: honors institutional_appointment_scopes + scope_rule

// REVENUE OVERVIEW
app.get('/sis/rectorate-portal/finance/revenue', requireRole('rectorate'), async (req, res) => {
  try {
    const pool = req.app.locals.pool;
    const bySem = await pool.query(`SELECT academic_year, semester_number, COALESCE(SUM(paid_amount),0) AS total, COUNT(*)::int AS invoices FROM semester_invoices GROUP BY academic_year, semester_number ORDER BY academic_year DESC, semester_number DESC`);
    const total = await pool.query(`SELECT COALESCE(SUM(paid_amount),0) AS t FROM semester_invoices`);
    res.render('rectorate-finance-revenue', { user: req.session.user, bySem: bySem.rows, total: total.rows[0].t });
  } catch(e) { console.error(e); res.status(500).send('Error'); }
});

// EXPENSES OVERVIEW
app.get('/sis/rectorate-portal/finance/expenses', requireRole('rectorate'), async (req, res) => {
  try {
    const pool = req.app.locals.pool;
    const byCat = await pool.query(`SELECT category, COALESCE(SUM(amount),0) AS total, COUNT(*)::int AS entries FROM university_expenses GROUP BY category ORDER BY total DESC`);
    const total = await pool.query(`SELECT COALESCE(SUM(amount),0) AS t FROM university_expenses`);
    res.render('rectorate-finance-expenses', { user: req.session.user, byCat: byCat.rows, total: total.rows[0].t });
  } catch(e) { console.error(e); res.status(500).send('Error'); }
});

// NET FUNDS
app.get('/sis/rectorate-portal/finance/net', requireRole('rectorate'), async (req, res) => {
  try {
    const pool = req.app.locals.pool;
    const [rev, exp] = await Promise.all([
      pool.query(`SELECT COALESCE(SUM(paid_amount),0) AS t FROM semester_invoices`),
      pool.query(`SELECT COALESCE(SUM(amount),0) AS t FROM university_expenses`)
    ]);
    const revenue = Number(rev.rows[0].t);
    const expenses = Number(exp.rows[0].t);
    const bySem = await pool.query(`
      WITH r AS (SELECT academic_year, semester_number, SUM(paid_amount) AS rev FROM semester_invoices GROUP BY academic_year, semester_number),
           e AS (SELECT academic_year, semester_number, SUM(amount) AS exp FROM university_expenses GROUP BY academic_year, semester_number)
      SELECT COALESCE(r.academic_year, e.academic_year) AS ay,
             COALESCE(r.semester_number, e.semester_number) AS sem,
             COALESCE(r.rev,0) AS revenue, COALESCE(e.exp,0) AS expenses
        FROM r FULL OUTER JOIN e ON r.academic_year=e.academic_year AND r.semester_number=e.semester_number
       ORDER BY ay DESC NULLS LAST, sem DESC NULLS LAST`);
    res.render('rectorate-finance-net', { user: req.session.user, revenue, expenses, net: revenue - expenses, bySem: bySem.rows });
  } catch(e) { console.error(e); res.status(500).send('Error'); }
});

// AUDIT
app.get('/sis/rectorate-portal/finance/audit', requireRole('rectorate'), async (req, res) => {
  try {
    const pool = req.app.locals.pool;
    let rows = [];
    try {
      const r = await pool.query(`SELECT id, action, entity_type, entity_id, created_at FROM audit_logs ORDER BY created_at DESC LIMIT 100`);
      rows = r.rows;
    } catch(e) {}
    res.render('rectorate-finance-audit', { user: req.session.user, logs: rows });
  } catch(e) { console.error(e); res.status(500).send('Error'); }
});

// --- EXECUTIVE BRIEFINGS VIEW (REAL DATA) ---
app.get('/sis/rectorate-portal/briefings', requireRole('rectorate'), async (req, res) => {
  try {
    const pool = req.app.locals.pool;
    
    // 1. Pending Appointments
    const pendingAppts = await pool.query(`
      SELECT a.id, a.appointment_reference, a.portfolio_title, a.status,
             a.created_at, a.starts_at,
             u.full_name AS candidate_name, u.email AS candidate_email,
             ou.unit_name AS target_unit
        FROM institutional_appointments a
        LEFT JOIN users u ON u.id = a.user_id
        LEFT JOIN organizational_units ou ON ou.id = a.organizational_unit_id
       WHERE a.status = 'pending'
       ORDER BY a.created_at DESC LIMIT 20
    `).catch(() => ({ rows: [] }));

    // 2. Recent Expenses
    const recentExpenses = await pool.query(`
      SELECT id, category, description, amount, academic_year, semester_number, created_at
        FROM university_expenses
       ORDER BY created_at DESC LIMIT 20
    `).catch(() => ({ rows: [] }));

    res.render('rectorate-executive-briefings', {
      user: req.session.user,
      pendingAppts: pendingAppts.rows,
      recentExpenses: recentExpenses.rows
    });
  } catch (e) {
    console.error('Briefings Error:', e);
    res.status(500).send('Error loading briefings.');
  }
});

// --- STRATEGIC OBJECTIVES VIEW (REAL DATA) ---
// --- ACTION: Issue a directive to responsible office ---
app.post('/sis/rectorate-portal/objectives/:id/directive', requireRole('rectorate'), async (req, res) => {
  try {
    const pool = req.app.locals.pool;
    const objId = req.params.id;
    const { directive_text } = req.body;
    const senderId = req.session.user.id;

    const obj = await pool.query(
      'SELECT title, responsible_unit_id FROM strategic_objectives WHERE id = $1',
      [objId]
    );

    if (obj.rows.length === 0) {
      return res.redirect('/sis/rectorate-portal/objectives?err=Objective+not+found');
    }

    // Find the director of that unit (if any)
    let receiverId = null;
    if (obj.rows[0].responsible_unit_id) {
      const dir = await pool.query(
        `SELECT a.user_id FROM institutional_appointments a
          WHERE a.organizational_unit_id = $1 AND a.status='active' LIMIT 1`,
        [obj.rows[0].responsible_unit_id]
      );
      if (dir.rows.length > 0) receiverId = dir.rows[0].user_id;
    }
    // If no director assigned, default to rector self (so the message exists in DB at least)
    if (!receiverId) receiverId = senderId;

    await pool.query(
      `INSERT INTO messages (sender_id, receiver_id, subject, body, is_read, created_at)
       VALUES ($1, $2, $3, $4, 0, NOW())`,
      [
        senderId,
        receiverId,
        'Rector Directive: ' + obj.rows[0].title,
        directive_text || 'Please prioritize progress on this strategic objective.',
      ]
    );

    res.redirect('/sis/rectorate-portal/objectives?done=Directive+issued');
  } catch (e) {
    console.error('Directive error:', e);
    res.redirect('/sis/rectorate-portal/objectives?err=' + encodeURIComponent(e.message));
  }
});

// --- ACTION: Mark objective as achieved ---
app.post('/sis/rectorate-portal/objectives/:id/achieve', requireRole('rectorate'), async (req, res) => {
  try {
    const pool = req.app.locals.pool;
    await pool.query(
      `UPDATE strategic_objectives SET status='achieved', updated_at=NOW() WHERE id = $1`,
      [req.params.id]
    );
    res.redirect('/sis/rectorate-portal/objectives?done=Objective+marked+achieved');
  } catch (e) {
    res.redirect('/sis/rectorate-portal/objectives?err=' + encodeURIComponent(e.message));
  }
});

// --- ACTION: Issue Directive (AUTO) ---
app.get("/sis/rectorate-portal/objectives/:id/directive", requireRole("rectorate"), async (req, res) => {
  try {
    const pool = req.app.locals.pool;
    const objId = req.params.id;
    const senderId = req.session.user.id;

    const obj = await pool.query("SELECT title, responsible_unit_id FROM strategic_objectives WHERE id = $1", [objId]);
    if (obj.rows.length === 0) return res.redirect("/sis/rectorate-portal/objectives?err=Objective+not+found");

    const title = obj.rows[0].title;
    const unitId = obj.rows[0].responsible_unit_id;

    let receiverId = senderId;
    let unitName = "Office";
    if (unitId) {
      const unit = await pool.query("SELECT unit_name FROM organizational_units WHERE id = $1", [unitId]);
      if (unit.rows.length > 0) unitName = unit.rows[0].unit_name;

      const dir = await pool.query("SELECT user_id FROM institutional_appointments WHERE organizational_unit_id = $1 AND status='active' LIMIT 1", [unitId]);
      if (dir.rows.length > 0) receiverId = dir.rows[0].user_id;
    }

    const NL = String.fromCharCode(10);
    const body = [
      "OFFICIAL DIRECTIVE FROM THE RECTORATE",
      "",
      "To: Director of " + unitName,
      "Regarding: " + title,
      "",
      "You are hereby instructed to provide an urgent update and action plan regarding this strategic objective. Please ensure immediate compliance.",
      "",
      "Signed,",
      "Office of the Rector"
    ].join(NL);

    await pool.query(
      "INSERT INTO messages (sender_id, receiver_id, subject, body, is_read, created_at) VALUES ($1, $2, $3, $4, 0, NOW())",
      [senderId, receiverId, "Rector Directive: " + title, body]
    );

    res.redirect("/sis/rectorate-portal/objectives?done=Directive+automatically+sent+to+" + encodeURIComponent(unitName));
  } catch(e) {
    res.redirect("/sis/rectorate-portal/objectives?err=" + encodeURIComponent(e.message));
  }
});

// --- ACTION: Mark Achieved ---

// --- ACTION: Mark Achieved (GET) ---
app.get('/sis/rectorate-portal/objectives/:id/achieve', requireRole('rectorate'), async (req, res) => {
  try {
    const pool = req.app.locals.pool;
    await pool.query("UPDATE strategic_objectives SET status='achieved', updated_at=NOW() WHERE id = $1", [req.params.id]);
    res.redirect('/sis/rectorate-portal/objectives?done=Objective+marked+as+achieved');
  } catch(e) {
    res.redirect('/sis/rectorate-portal/objectives?err=' + encodeURIComponent(e.message));
  }
});

app.get('/sis/rectorate-portal/objectives', requireRole('rectorate'), async (req, res) => {
  try {
    const pool = req.app.locals.pool;
    
    // Fetch the objectives
    const objectives = await pool.query('SELECT * FROM strategic_objectives ORDER BY deadline ASC').catch(() => ({ rows: [] }));
    
    // For each objective, run its metric_query to get the REAL current value
    for (let obj of objectives.rows) {
      if (obj.metric_query) {
        try {
          const result = await pool.query(obj.metric_query);
          // Assume the query returns a single number as the first column
          const key = Object.keys(result.rows[0])[0];
          obj.current_value = Number(result.rows[0][key] || 0);
        } catch (e) {
          console.error('Metric query failed for objective', obj.id, ':', e.message);
          obj.current_value = 0;
        }
      } else {
        obj.current_value = 0;
      }
    }

    res.render('rectorate-objectives', {
      user: req.session.user,
      objectives: objectives.rows,
      flashMessage: req.query.done || null,
      errorMessage: req.query.err || null
    });
  } catch (e) {
    console.error('Objectives Error:', e);
    res.status(500).send('Error loading objectives.');
  }
});

// --- EXECUTIVE CALENDAR ---
// --- ACTION: Add new calendar event (Secretariat/Rector) ---
app.post("/sis/rectorate-portal/calendar/add", requireRole("rectorate"), async (req, res) => {
  try {
    const pool = req.app.locals.pool;
    const { title, event_type, event_date, start_time, end_time, location, agenda_deadline, responsible_unit_id } = req.body;
    
    await pool.query(
      `INSERT INTO rectorate_events 
       (title, event_type, event_date, start_time, end_time, location, agenda_deadline, responsible_unit_id, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending')`,
      [title, event_type, event_date, start_time || null, end_time || null, location || null, agenda_deadline || null, responsible_unit_id || null]
    );
    
    res.redirect("/sis/rectorate-portal/calendar?done=New+event+added+successfully");
  } catch(e) {
    console.error("Add event error:", e);
    res.redirect("/sis/rectorate-portal/calendar?err=" + encodeURIComponent(e.message));
  }
});

// --- ACCREDITATION PAGE ---
// --- RESEARCH & INNOVATION PAGE ---
app.get("/sis/rectorate-portal/research", requireRole("rectorate"), async (req, res) => {
  try {
    const pool = req.app.locals.pool;
    
    const outputs = await pool.query("SELECT * FROM research_outputs ORDER BY publication_date DESC").catch(() => ({ rows: [] }));
    const grants = await pool.query("SELECT * FROM grant_applications ORDER BY submitted_date DESC").catch(() => ({ rows: [] }));
    
    const stats = {
      total_publications: outputs.rows.filter(r => r.output_type === "publication").length,
      total_citations: outputs.rows.reduce((sum, r) => sum + (r.citation_count || 0), 0),
      total_grants_active: grants.rows.filter(g => g.status === "approved" || g.status === "under_review").length,
      total_funding_requested: grants.rows.reduce((sum, g) => sum + Number(g.requested_amount || 0), 0)
    };

    res.render("rectorate-research", {
      user: req.session.user,
      outputs: outputs.rows,
      grants: grants.rows,
      stats: stats,
      flashMessage: req.query.done || null,
      errorMessage: req.query.err || null
    });
  } catch(e) {
    console.error("Research error:", e);
    res.status(500).send("Error: " + e.message);
  }
});

// --- ACTION: Approve grant ---
app.get("/sis/rectorate-portal/research/grant/:id/approve", requireRole("rectorate"), async (req, res) => {
  try {
    const pool = req.app.locals.pool;
    await pool.query("UPDATE grant_applications SET status='approved', decision_date=NOW() WHERE id=$1", [req.params.id]);
    res.redirect("/sis/rectorate-portal/research?done=Grant+approved");
  } catch(e) {
    res.redirect("/sis/rectorate-portal/research?err=" + encodeURIComponent(e.message));
  }
});

// --- ACTION: Reject grant ---
app.get("/sis/rectorate-portal/research/grant/:id/reject", requireRole("rectorate"), async (req, res) => {
  try {
    const pool = req.app.locals.pool;
    await pool.query("UPDATE grant_applications SET status='rejected', decision_date=NOW() WHERE id=$1", [req.params.id]);
    res.redirect("/sis/rectorate-portal/research?done=Grant+rejected");
  } catch(e) {
    res.redirect("/sis/rectorate-portal/research?err=" + encodeURIComponent(e.message));
  }
});

// --- GROWTH & FINANCE PAGE ---
app.get("/sis/rectorate-portal/growth", requireRole("rectorate"), async (req, res) => {
  try {
    const pool = req.app.locals.pool;
    
    const enrollment = await pool.query(`
      SELECT EXTRACT(YEAR FROM created_at) AS year, COUNT(*)::int AS count
        FROM student_profiles
       GROUP BY EXTRACT(YEAR FROM created_at)
       ORDER BY year DESC LIMIT 5
    `).catch(() => ({ rows: [] }));

    const revenue = await pool.query("SELECT COALESCE(SUM(paid_amount),0) AS total FROM semester_invoices").catch(() => ({ rows: [{ total: 0 }] }));
    const expenses = await pool.query("SELECT COALESCE(SUM(amount),0) AS total FROM university_expenses").catch(() => ({ rows: [{ total: 0 }] }));
    
    const budgets = await pool.query(`
      SELECT category, COALESCE(SUM(amount),0) AS spent
        FROM university_expenses
       GROUP BY category
       ORDER BY spent DESC
    `).catch(() => ({ rows: [] }));

    const rev = Number(revenue.rows[0].total || 0);
    const exp = Number(expenses.rows[0].total || 0);

    res.render("rectorate-growth", {
      user: req.session.user,
      enrollment: enrollment.rows,
      revenue: rev,
      expenses: exp,
      net: rev - exp,
      budgets: budgets.rows,
      flashMessage: req.query.done || null,
      errorMessage: req.query.err || null
    });
  } catch(e) {
    console.error("Growth error:", e);
    res.status(500).send("Error: " + e.message);
  }
});

// --- ACTION: Reallocate budget (placeholder, updates expense category) ---
app.get("/sis/rectorate-portal/growth/reallocate/:category", requireRole("rectorate"), async (req, res) => {
  try {
    const pool = req.app.locals.pool;
    await pool.query(
      "UPDATE university_expenses SET amount = amount * 1.1 WHERE category = $1",
      [req.params.category]
    );
    res.redirect("/sis/rectorate-portal/growth?done=Budget+reallocated+to+" + encodeURIComponent(req.params.category));
  } catch(e) {
    res.redirect("/sis/rectorate-portal/growth?err=" + encodeURIComponent(e.message));
  }
});

app.get("/sis/rectorate-portal/accreditation", requireRole("rectorate"), async (req, res) => {
  try {
    const pool = req.app.locals.pool;
    const records = await pool.query(`
      SELECT a.*, u.full_name AS signed_off_by_name
        FROM accreditations a
        LEFT JOIN users u ON u.id = a.signed_off_by
       ORDER BY 
         CASE a.status 
           WHEN 'expired' THEN 1 
           WHEN 'expiring' THEN 2 
           WHEN 'pending' THEN 3 
           WHEN 'active' THEN 4 
         END,
         a.expiration_date ASC NULLS LAST
    `).catch(() => ({ rows: [] }));

    res.render("rectorate-accreditation", {
      user: req.session.user,
      records: records.rows,
      flashMessage: req.query.done || null,
      errorMessage: req.query.err || null
    });
  } catch(e) {
    console.error("Accreditation error:", e);
    res.status(500).send("Error: " + e.message);
  }
});

// --- ACTION: Sign off self-eval ---
app.get("/sis/rectorate-portal/accreditation/:id/signoff", requireRole("rectorate"), async (req, res) => {
  try {
    const pool = req.app.locals.pool;
    await pool.query(
      "UPDATE accreditations SET self_eval_status='approved', signed_off_by=$1, signed_off_at=NOW(), updated_at=NOW() WHERE id=$2",
      [req.session.user.id, req.params.id]
    );
    res.redirect("/sis/rectorate-portal/accreditation?done=Self-evaluation+signed+off");
  } catch(e) {
    res.redirect("/sis/rectorate-portal/accreditation?err=" + encodeURIComponent(e.message));
  }
});

// --- ACTION: Trigger corrective action ---
app.get("/sis/rectorate-portal/accreditation/:id/corrective", requireRole("rectorate"), async (req, res) => {
  try {
    const pool = req.app.locals.pool;
    await pool.query(
      "UPDATE accreditations SET corrective_action_requested=true, corrective_action_note='Rector has triggered mandatory corrective action', updated_at=NOW() WHERE id=$1",
      [req.params.id]
    );
    // Also send a message to the responsible dean (if you have faculty dean lookup, skip for now)
    await pool.query(
      "INSERT INTO messages (sender_id, receiver_id, subject, body, is_read, created_at) VALUES ($1, $1, $2, $3, 0, NOW())",
      [req.session.user.id, "Corrective Action Required — Accreditation", "The Rector has flagged this program for mandatory corrective action. Immediate remediation plan required."]
    );
    res.redirect("/sis/rectorate-portal/accreditation?done=Corrective+action+triggered");
  } catch(e) {
    res.redirect("/sis/rectorate-portal/accreditation?err=" + encodeURIComponent(e.message));
  }
});

// --- PARTNERSHIPS / MOUs PAGE ---
app.get("/sis/rectorate-portal/partnerships", requireRole("rectorate"), async (req, res) => {
  try {
    const pool = req.app.locals.pool;
    const partners = await pool.query(`
      SELECT p.*, u.full_name AS ratified_by_name
        FROM partnerships p
        LEFT JOIN users u ON u.id = p.ratified_by
       ORDER BY 
         CASE p.mou_status 
           WHEN 'expiring' THEN 1 
           WHEN 'pending' THEN 2 
           WHEN 'active' THEN 3 
           WHEN 'terminated' THEN 4 
         END,
         p.expiration_date ASC NULLS LAST
    `).catch(() => ({ rows: [] }));

    res.render("rectorate-partnerships", {
      user: req.session.user,
      partners: partners.rows,
      flashMessage: req.query.done || null,
      errorMessage: req.query.err || null
    });
  } catch(e) {
    console.error("Partnerships error:", e);
    res.status(500).send("Error: " + e.message);
  }
});

// --- ACTION: Ratify MoU ---
app.get("/sis/rectorate-portal/partnerships/:id/ratify", requireRole("rectorate"), async (req, res) => {
  try {
    const pool = req.app.locals.pool;
    await pool.query(
      "UPDATE partnerships SET mou_status='active', ratified_by=$1, ratified_at=NOW(), updated_at=NOW() WHERE id=$2",
      [req.session.user.id, req.params.id]
    );
    res.redirect("/sis/rectorate-portal/partnerships?done=MoU+ratified+and+activated");
  } catch(e) {
    res.redirect("/sis/rectorate-portal/partnerships?err=" + encodeURIComponent(e.message));
  }
});

// --- ACTION: Terminate MoU ---
app.get("/sis/rectorate-portal/partnerships/:id/terminate", requireRole("rectorate"), async (req, res) => {
  try {
    const pool = req.app.locals.pool;
    await pool.query(
      "UPDATE partnerships SET mou_status='terminated', terminated_by=$1, terminated_at=NOW(), updated_at=NOW() WHERE id=$2",
      [req.session.user.id, req.params.id]
    );
    res.redirect("/sis/rectorate-portal/partnerships?done=MoU+terminated");
  } catch(e) {
    res.redirect("/sis/rectorate-portal/partnerships?err=" + encodeURIComponent(e.message));
  }
});

// --- ACTION: Renew MoU (extends by 2 years) ---
app.get("/sis/rectorate-portal/partnerships/:id/renew", requireRole("rectorate"), async (req, res) => {
  try {
    const pool = req.app.locals.pool;
    await pool.query(
      "UPDATE partnerships SET mou_status='active', expiration_date = expiration_date + INTERVAL '2 years', updated_at=NOW() WHERE id=$1",
      [req.params.id]
    );
    res.redirect("/sis/rectorate-portal/partnerships?done=MoU+renewed+for+2+years");
  } catch(e) {
    res.redirect("/sis/rectorate-portal/partnerships?err=" + encodeURIComponent(e.message));
  }
});

// ============================================
// UNIVERSITY COMMUNICATION SYSTEM
// ============================================

// --- INBOX: List received messages ---
app.get("/sis/rectorate-portal/inbox", requireRole("rectorate"), async (req, res) => {
  try {
    const pool = req.app.locals.pool;
    const me = req.session.user.id;
    
    // Mark as read
    await pool.query("UPDATE messages SET is_read = 1, read_at = NOW() WHERE receiver_id = $1 AND is_read = 0", [me]).catch(() => {});
    
    const inbox = await pool.query(`
      SELECT m.*, u.full_name AS sender_name, u.role AS sender_role,
             ou.unit_name AS sender_unit
        FROM messages m
        LEFT JOIN users u ON u.id = m.sender_id
        LEFT JOIN institutional_appointments a ON a.user_id = u.id AND a.status = 'active'
        LEFT JOIN organizational_units ou ON ou.id = a.organizational_unit_id
       WHERE m.receiver_id = $1
       ORDER BY m.created_at DESC
       LIMIT 200
    `, [me]).catch(() => ({ rows: [] }));
    
    res.render("rectorate-inbox", {
      user: req.session.user,
      inbox: inbox.rows,
      flashMessage: req.query.done || null,
      errorMessage: req.query.err || null
    });
  } catch(e) {
    console.error("Inbox error:", e);
    res.status(500).send("Error: " + e.message);
  }
});

// --- SENT: List messages I sent ---
app.get("/sis/rectorate-portal/sent", requireRole("rectorate"), async (req, res) => {
  try {
    const pool = req.app.locals.pool;
    const sent = await pool.query(`
      SELECT m.*, u.full_name AS receiver_name, u.role AS receiver_role
        FROM messages m
        LEFT JOIN users u ON u.id = m.receiver_id
       WHERE m.sender_id = $1
       ORDER BY m.created_at DESC
       LIMIT 200
    `, [req.session.user.id]).catch(() => ({ rows: [] }));
    
    res.render("rectorate-sent", {
      user: req.session.user,
      sent: sent.rows,
      flashMessage: req.query.done || null,
      errorMessage: req.query.err || null
    });
  } catch(e) {
    console.error("Sent error:", e);
    res.status(500).send("Error: " + e.message);
  }
});

// --- COMPOSE: Form to send message ---
app.get("/sis/rectorate-portal/compose", requireRole("rectorate"), async (req, res) => {
  try {
    const pool = req.app.locals.pool;
    const recipients = await pool.query(`
      SELECT id, full_name, role, email
        FROM users
       WHERE is_active = 1 AND id != $1
         AND role IN ('director', 'dean', 'department_head', 'rectorate', 'admin')
       ORDER BY 
         CASE role
           WHEN 'rectorate' THEN 1
           WHEN 'admin' THEN 2
           WHEN 'dean' THEN 3
           WHEN 'director' THEN 4
           WHEN 'department_head' THEN 5
         END,
         full_name
       LIMIT 500
    `, [req.session.user.id]).catch(() => ({ rows: [] }));
    
    res.render("rectorate-compose", {
      user: req.session.user,
      recipients: recipients.rows,
      preselectedId: req.query.to || null,
      flashMessage: req.query.done || null,
      errorMessage: req.query.err || null
    });
  } catch(e) {
    console.error("Compose error:", e);
    res.status(500).send("Error: " + e.message);
  }
});

// --- COMPOSE: Send message ---
app.post("/sis/rectorate-portal/compose", requireRole("rectorate"), async (req, res) => {
  try {
    const pool = req.app.locals.pool;
    const { receiver_id, subject, body } = req.body;
    
    if (!receiver_id || !subject || !body) {
      return res.redirect("/sis/rectorate-portal/compose?err=All+fields+required");
    }
    
    await pool.query(
      "INSERT INTO messages (sender_id, receiver_id, subject, body, is_read) VALUES ($1, $2, $3, $4, 0)",
      [req.session.user.id, receiver_id, subject, body]
    );
    
    res.redirect("/sis/rectorate-portal/sent?done=Message+sent+successfully");
  } catch(e) {
    console.error("Send error:", e);
    res.redirect("/sis/rectorate-portal/compose?err=" + encodeURIComponent(e.message));
  }
});

// --- REPLY: Form to reply to a message ---
app.get("/sis/rectorate-portal/message/:id/reply", requireRole("rectorate"), async (req, res) => {
  try {
    const pool = req.app.locals.pool;
    const original = await pool.query(`
      SELECT m.*, u.full_name AS sender_name
        FROM messages m
        LEFT JOIN users u ON u.id = m.sender_id
       WHERE m.id = $1 AND m.receiver_id = $2
    `, [req.params.id, req.session.user.id]);
    
    if (original.rows.length === 0) {
      return res.redirect("/sis/rectorate-portal/inbox?err=Message+not+found");
    }
    
    res.render("rectorate-compose", {
      user: req.session.user,
      recipients: [{
        id: original.rows[0].sender_id,
        full_name: original.rows[0].sender_name,
        role: "reply",
        email: ""
      }],
      preselectedId: original.rows[0].sender_id,
      subjectDefault: "Re: " + (original.rows[0].subject || ""),
      bodyDefault: "",
      flashMessage: null,
      errorMessage: null
    });
  } catch(e) {
    console.error("Reply error:", e);
    res.redirect("/sis/rectorate-portal/inbox?err=" + encodeURIComponent(e.message));
  }
});

// --- ANNOUNCEMENTS: List ---
app.get("/sis/rectorate-portal/announcements", requireRole("rectorate"), async (req, res) => {
  try {
    const pool = req.app.locals.pool;
    const list = await pool.query(`
      SELECT a.*, u.full_name AS sender_name
        FROM announcements a
        LEFT JOIN users u ON u.id = a.sender_id
       ORDER BY a.created_at DESC
       LIMIT 100
    `).catch(() => ({ rows: [] }));
    
    res.render("rectorate-announcements", {
      user: req.session.user,
      announcements: list.rows,
      flashMessage: req.query.done || null,
      errorMessage: req.query.err || null
    });
  } catch(e) {
    console.error("Announcements error:", e);
    res.status(500).send("Error: " + e.message);
  }
});

// --- ANNOUNCEMENTS: Create form ---
app.get("/sis/rectorate-portal/announcements/new", requireRole("rectorate"), async (req, res) => {
  try {
    const pool = req.app.locals.pool;
    const faculties = await pool.query("SELECT id, faculty_name FROM faculties ORDER BY faculty_name").catch(() => ({ rows: [] }));
    
    res.render("rectorate-announcement-new", {
      user: req.session.user,
      faculties: faculties.rows,
      flashMessage: null,
      errorMessage: null
    });
  } catch(e) {
    console.error(e);
    res.status(500).send("Error: " + e.message);
  }
});

// --- ANNOUNCEMENTS: Create action ---
app.post("/sis/rectorate-portal/announcements/new", requireRole("rectorate"), async (req, res) => {
  try {
    const pool = req.app.locals.pool;
    const { title, body, audience, target_role, target_faculty_id, priority } = req.body;
    
    await pool.query(
      `INSERT INTO announcements (title, body, sender_id, audience, target_role, target_faculty_id, priority)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [title, body, req.session.user.id, audience || "all", target_role || null, target_faculty_id || null, priority || "normal"]
    );
    
    res.redirect("/sis/rectorate-portal/announcements?done=Announcement+published");
  } catch(e) {
    console.error(e);
    res.redirect("/sis/rectorate-portal/announcements?err=" + encodeURIComponent(e.message));
  }
});

// --- NOTIFICATION BELL API: count + latest ---
app.get("/sis/rectorate-portal/api/notifications", requireRole("rectorate"), async (req, res) => {
  try {
    const pool = req.app.locals.pool;
    const me = req.session.user.id;
    
    const count = await pool.query(
      "SELECT COUNT(*)::int AS n FROM messages WHERE receiver_id = $1 AND is_read = 0",
      [me]
    );
    
    const recent = await pool.query(`
      SELECT m.id, m.subject, m.is_read, m.created_at, u.full_name AS sender_name
        FROM messages m
        LEFT JOIN users u ON u.id = m.sender_id
       WHERE m.receiver_id = $1
       ORDER BY m.created_at DESC
       LIMIT 5
    `, [me]);
    
    res.json({
      unread: count.rows[0].n,
      messages: recent.rows
    });
  } catch(e) {
    res.json({ unread: 0, messages: [] });
  }
});

app.get("/sis/rectorate-portal/calendar", requireRole("rectorate"), async (req, res) => {
  try {
    const pool = req.app.locals.pool;
    const events = await pool.query(`
      SELECT e.*, ou.unit_name AS responsible_unit,
             u.full_name AS delegate_name
        FROM rectorate_events e
        LEFT JOIN organizational_units ou ON ou.id = e.responsible_unit_id
        LEFT JOIN users u ON u.id = e.delegate_to
       ORDER BY e.event_date ASC
    `).catch(() => ({ rows: [] }));

    const vrs = await pool.query(
      "SELECT id, full_name FROM users WHERE role = 'rectorate' AND is_active = 1 ORDER BY full_name"
    ).catch(() => ({ rows: [] }));

    const units = await pool.query(
      "SELECT id, unit_name FROM organizational_units WHERE unit_type = 'directorate' AND is_active = true ORDER BY unit_name"
    ).catch(() => ({ rows: [] }));

    res.render("rectorate-calendar", {
      user: req.session.user,
      events: events.rows,
      viceRectors: vrs.rows,
      directorates: units.rows,
      flashMessage: req.query.done || null,
      errorMessage: req.query.err || null
    });
  } catch(e) {
    console.error("Calendar error:", e);
    res.status(500).send("Error loading calendar: " + e.message);
  }
});

// --- ACTION: Confirm attendance ---
app.get("/sis/rectorate-portal/calendar/:id/confirm", requireRole("rectorate"), async (req, res) => {
  try {
    const pool = req.app.locals.pool;
    await pool.query(
      "UPDATE rectorate_events SET status='confirmed', confirmed_at=NOW(), updated_at=NOW() WHERE id = $1",
      [req.params.id]
    );
    res.redirect("/sis/rectorate-portal/calendar?done=Event+confirmed");
  } catch(e) {
    res.redirect("/sis/rectorate-portal/calendar?err=" + encodeURIComponent(e.message));
  }
});

// --- ACTION: Delegate to Vice Rector ---
app.get("/sis/rectorate-portal/calendar/:id/delegate/:vrId", requireRole("rectorate"), async (req, res) => {
  try {
    const pool = req.app.locals.pool;
    await pool.query(
      "UPDATE rectorate_events SET status='delegated', delegate_to=$1, updated_at=NOW() WHERE id = $2",
      [req.params.vrId, req.params.id]
    );
    res.redirect("/sis/rectorate-portal/calendar?done=Delegated+to+Vice+Rector");
  } catch(e) {
    res.redirect("/sis/rectorate-portal/calendar?err=" + encodeURIComponent(e.message));
  }
});

// --- ACTION: Request Briefing ---
app.get("/sis/rectorate-portal/calendar/:id/briefing", requireRole("rectorate"), async (req, res) => {
  try {
    const pool = req.app.locals.pool;
    const senderId = req.session.user.id;
    const ev = await pool.query("SELECT title, responsible_unit_id FROM rectorate_events WHERE id = $1", [req.params.id]);
    if (ev.rows.length === 0) return res.redirect("/sis/rectorate-portal/calendar?err=Event+not+found");

    const unitId = ev.rows[0].responsible_unit_id;
    let receiverId = senderId;
    if (unitId) {
      const dir = await pool.query(
        "SELECT user_id FROM institutional_appointments WHERE organizational_unit_id = $1 AND status='active' LIMIT 1",
        [unitId]
      );
      if (dir.rows.length > 0) receiverId = dir.rows[0].user_id;
    }

    await pool.query(
      "INSERT INTO messages (sender_id, receiver_id, subject, body, is_read, created_at) VALUES ($1, $2, $3, $4, 0, NOW())",
      [senderId, receiverId, "Briefing Request: " + ev.rows[0].title,
       "The Rector requests a full briefing pack (agenda, background documents, and speaking notes) for this event. Please prepare and submit before the deadline."]
    );
    res.redirect("/sis/rectorate-portal/calendar?done=Briefing+requested+from+secretariat");
  } catch(e) {
    res.redirect("/sis/rectorate-portal/calendar?err=" + encodeURIComponent(e.message));
  }
});

// --- ACTION: Flag Conflict ---
app.get("/sis/rectorate-portal/calendar/:id/conflict", requireRole("rectorate"), async (req, res) => {
  try {
    const pool = req.app.locals.pool;
    await pool.query(
      "UPDATE rectorate_events SET status='conflict', conflict_note='Flagged by Rector', updated_at=NOW() WHERE id = $1",
      [req.params.id]
    );
    res.redirect("/sis/rectorate-portal/calendar?done=Conflict+flagged+for+secretariat");
  } catch(e) {
    res.redirect("/sis/rectorate-portal/calendar?err=" + encodeURIComponent(e.message));
  }
});

// --- ACTION: Mark Done ---
app.get("/sis/rectorate-portal/calendar/:id/done", requireRole("rectorate"), async (req, res) => {
  try {
    const pool = req.app.locals.pool;
    await pool.query(
      "UPDATE rectorate_events SET status='completed', completed_at=NOW(), updated_at=NOW() WHERE id = $1",
      [req.params.id]
    );
    res.redirect("/sis/rectorate-portal/calendar?done=Event+marked+completed");
  } catch(e) {
    res.redirect("/sis/rectorate-portal/calendar?err=" + encodeURIComponent(e.message));
  }
});

app.get('/sis/rectorate-portal/finance', requireRole('rectorate'), async (req, res) => {
  try {
    const pool = req.app.locals.pool;
    
    // 1. Get Revenue (Total paid)
    const rev = await pool.query(`SELECT COALESCE(SUM(paid_amount),0) AS total FROM semester_invoices`);
    
    // 2. Get Expenses
    const exp = await pool.query(`SELECT COALESCE(SUM(amount),0) AS total FROM university_expenses`);
    
    // 3. Group Revenue by Semester
    const revSem = await pool.query(`
      SELECT academic_year, semester_number, SUM(paid_amount) AS total
      FROM semester_invoices
      GROUP BY academic_year, semester_number
      ORDER BY academic_year DESC, semester_number DESC
    `);
    
    // 4. Group Expenses by Semester
    const expSem = await pool.query(`
      SELECT academic_year, semester_number, SUM(amount) AS total
      FROM university_expenses
      GROUP BY academic_year, semester_number
      ORDER BY academic_year DESC, semester_number DESC
    `);
    
    // 5. Group Revenue by VR (using the organizational_unit parent_id)
    const revVR = await pool.query(`
      SELECT p.unit_code AS vr_code, p.unit_name AS vr_name, COALESCE(SUM(i.paid_amount),0) AS total
      FROM semester_invoices i
      JOIN users u ON u.id = i.student_id
      JOIN student_profiles sp ON sp.user_id = u.id
      JOIN departments d ON d.id = sp.department_id
      JOIN faculties f ON f.id = d.faculty_id
      LEFT JOIN organizational_units p ON p.unit_type = 'vice_rectorate'
      WHERE p.unit_code IS NOT NULL
      GROUP BY p.unit_code, p.unit_name
    `);

    res.render('rectorate-finance', {
      user: req.session.user,
      revenue: rev.rows[0].total,
      expenses: exp.rows[0].total,
      net: rev.rows[0].total - exp.rows[0].total,
      revSem: revSem.rows,
      expSem: expSem.rows,
      revVR: revVR.rows
    });
  } catch (err) {
    console.error('Rectorate finance error:', err);
    res.status(500).send('Error loading finance data');
  }
});

app.get('/sis/rectorate-portal', requireRole('rectorate'), async (req, res) => {
  try {
    const userId = institutionalAuthorization.getSessionUserId(req.session.user);

    const identityResult = await pool.query(`
      SELECT id, username, full_name, role, is_active
      FROM public.users
      WHERE id = $1
        AND LOWER(COALESCE(is_active::text, '')) IN ('1', 'true', 't')
      LIMIT 1
    `, [userId]);

    const currentUser = identityResult.rows[0];
    if (!currentUser || currentUser.role !== 'rectorate') {
      return res.status(403).send('Your Rectorate Portal account is not active or authorized.');
    }

    // 1) Active appointments
    const result = await pool.query(`
      SELECT a.id, a.appointment_reference, a.portfolio_title,
             a.portfolio_scope, a.starts_at, a.ends_at,
             pos.position_code, pos.position_title
      FROM public.institutional_appointments a
      JOIN public.institutional_positions pos ON pos.id = a.position_id
      WHERE a.user_id = $1
        AND a.status = 'active'
        AND a.starts_at <= NOW()
        AND (a.ends_at IS NULL OR a.ends_at >= NOW())
        AND pos.is_active = TRUE
      ORDER BY a.starts_at DESC, a.id DESC
    `, [userId]);

    const appointments = result.rows;

    // 2) Permissions with scope_rule
    let permissions = [];
    let scopeRules = new Set();
    if (appointments.length) {
      const permissionResult = await pool.query(`
        SELECT DISTINCT perm.permission_code,
               perm.permission_name, pp.scope_rule
        FROM public.institutional_appointments a
        JOIN public.institutional_positions pos
          ON pos.id = a.position_id AND pos.is_active = TRUE
        JOIN public.institutional_position_permissions pp
          ON pp.position_id = pos.id AND pp.is_active = TRUE
        JOIN public.institutional_permissions perm
          ON perm.id = pp.permission_id AND perm.is_active = TRUE
        WHERE a.user_id = $1
          AND a.status = 'active'
          AND a.starts_at <= NOW()
          AND (a.ends_at IS NULL OR a.ends_at >= NOW())
        ORDER BY perm.permission_name
      `, [userId]);

      permissions = permissionResult.rows;
      permissions.forEach(p => scopeRules.add(p.scope_rule));
    }

    // 3) Appointment scopes
    let scopedUnitIds = [];
    let scopedFacIds = [];
    let scopedDeptIds = [];
    let scopedDeptCodes = [];
    if (appointments.length) {
      const scopeResult = await pool.query(`
        SELECT scope_type, organizational_unit_id, faculty_id, department_id
        FROM public.institutional_appointment_scopes
        WHERE appointment_id = ANY($1::bigint[])
          AND is_active = TRUE
          AND starts_at <= NOW()
          AND (ends_at IS NULL OR ends_at >= NOW())
      `, [appointments.map(a => Number(a.id))]);

      scopeResult.rows.forEach(s => {
        if (s.scope_type === 'organizational_unit' && s.organizational_unit_id) scopedUnitIds.push(s.organizational_unit_id);
        if (s.scope_type === 'faculty' && s.faculty_id) scopedFacIds.push(s.faculty_id);
        if (s.scope_type === 'department' && s.department_id) scopedDeptIds.push(s.department_id);
      });

      // 4) Resolve department IDs -> department codes (for directives.target_dept / rectorate_tasks.assigned_to_dept)
      if (scopedDeptIds.length) {
        const deptResult = await pool.query(`
          SELECT code FROM public.departments WHERE id = ANY($1::int[])
        `, [scopedDeptIds]);
        scopedDeptCodes = deptResult.rows.map(r => r.code).filter(Boolean);
      }
    }

    // Scope resolution flags
    const universityWide = scopeRules.has('university_wide');
    const appointmentScoped = scopeRules.has('appointment_scope');
    const portfolioScoped = scopeRules.has('explicit_portfolio');

    // Helpers: build WHERE fragments with proper parameter numbering
    const frag = (array, cast) => array && array.length ? `ARRAY[${array.join(',')}]::${cast}` : `'{}'::${cast}`;

    const universityWideLit = universityWide ? 'TRUE' : 'FALSE';
    const facIdsLit = frag(scopedFacIds, 'int[]') ;
    const deptIdsLit = frag(scopedDeptIds, 'int[]') ;
    const deptCodesLit = frag(scopedDeptCodes, 'text[]') ;

    // 5) Scoped queries — all use the same scope literals
    const [
      senateSummaryResult,
      senateRecentResult,
      directiveSummaryResult,
      directiveRecentResult,
      taskSummaryResult,
      taskRecentResult,
      kpiResult,
      inboxResult
    ] = await Promise.all([
      pool.query(`
        SELECT COUNT(*)::int AS total,
               COUNT(*) FILTER (WHERE LOWER(TRIM(status)) = 'pending')::int AS pending
        FROM public.senate_requests
        WHERE ${universityWideLit}
      `),
      pool.query(`
        SELECT id, title, request_type, submitted_by, status, created_at, reviewed_at
        FROM public.senate_requests
        WHERE ${universityWideLit}
        ORDER BY created_at DESC, id DESC
        LIMIT 8
      `),
      pool.query(`
        SELECT COUNT(*)::int AS total
        FROM public.directives
        WHERE ${universityWideLit}
          OR target_dept = ANY(${deptCodesLit})
      `),
      pool.query(`
        SELECT id, sender_id, target_dept, subject, created_at
        FROM public.directives
        WHERE ${universityWideLit}
          OR target_dept = ANY(${deptCodesLit})
        ORDER BY created_at DESC, id DESC
        LIMIT 8
      `),
      pool.query(`
        SELECT COUNT(*)::int AS total,
               COUNT(*) FILTER (WHERE LOWER(TRIM(status)) NOT IN ('completed','cancelled','closed'))::int AS open,
               COUNT(*) FILTER (WHERE deadline < CURRENT_DATE AND LOWER(TRIM(status)) NOT IN ('completed','cancelled','closed'))::int AS overdue,
               COUNT(*) FILTER (WHERE LOWER(TRIM(status)) = 'completed')::int AS completed
        FROM public.rectorate_tasks
        WHERE ${universityWideLit}
          OR assigned_to_dept = ANY(${deptCodesLit})
      `),
      pool.query(`
        SELECT id, title, description, assigned_to_dept, assigned_by, status, deadline, created_at, completed_at
        FROM public.rectorate_tasks
        WHERE ${universityWideLit}
          OR assigned_to_dept = ANY(${deptCodesLit})
        ORDER BY created_at DESC, id DESC
        LIMIT 8
      `),
      pool.query(`
        SELECT
          (SELECT COUNT(*)::int FROM public.users
           WHERE role = 'student'
             AND LOWER(COALESCE(is_active::text, '')) IN ('1','true','t')
             AND (${universityWideLit}
                  OR department_id = ANY(${deptIdsLit})
                  OR faculty_id = ANY(${facIdsLit}))) AS students,
          (SELECT COUNT(*)::int FROM public.faculties f
           WHERE f.is_active = TRUE
             AND (${universityWideLit} OR f.id IN (
               SELECT sc.faculty_id
               FROM public.institutional_appointment_scopes sc
               JOIN public.institutional_appointments a ON a.id = sc.appointment_id
               WHERE a.user_id = ${userId}
                 AND a.status = 'active'
                 AND a.starts_at <= NOW()
                 AND (a.ends_at IS NULL OR a.ends_at >= NOW())
                 AND sc.is_active = TRUE
                 AND sc.scope_type = 'faculty'
                 AND sc.starts_at <= NOW()
                 AND (sc.ends_at IS NULL OR sc.ends_at >= NOW())
             ))) AS faculties,
          (SELECT COUNT(DISTINCT TRIM(program))::int
           FROM public.fee_structure
           WHERE program IS NOT NULL AND TRIM(program) <> '') AS programs,
          COALESCE(
            (SELECT academic_year || ' · ' || term
             FROM public.academic_periods
             WHERE is_active = TRUE
             ORDER BY start_date DESC NULLS LAST, id DESC
             LIMIT 1),
            'Academic period not configured'
          ) AS term
      `),
      pool.query(`
        SELECT (
          (SELECT COUNT(*) FROM public.notifications WHERE user_id = $1 AND is_read = 0)
          +
          (SELECT COUNT(*) FROM public.messages WHERE receiver_id = $1 AND is_read = 0)
        )::int AS unread_count
      `, [userId])
    ]);

    const executiveOverview = {
      senateRequests: {
        ...senateSummaryResult.rows[0],
        recent: senateRecentResult.rows
      },
      directives: {
        ...directiveSummaryResult.rows[0],
        recent: directiveRecentResult.rows
      },
      tasks: {
        ...taskSummaryResult.rows[0],
        recent: taskRecentResult.rows
      },
      kpi: kpiResult.rows[0],
      inbox: {
        unreadCount: Number(inboxResult.rows[0].unread_count) || 0
      }
    };

    // === RECTORATE REAL KPIs ===
    const [rectorStats, vrBreakdown, directorateList, pendingDecisions] = await Promise.all([
      pool.query(`
        SELECT
          (SELECT COUNT(*)::int FROM student_profiles WHERE status='active') AS students,
          (SELECT COUNT(*)::int FROM faculties) AS faculties,
          (SELECT COUNT(*)::int FROM departments) AS departments,
          (SELECT COUNT(*)::int FROM users WHERE role='teacher' AND is_active=1) AS academic_staff,
          (SELECT COUNT(*)::int FROM users WHERE role='director' AND is_active=1) AS directors,
          (SELECT COALESCE(SUM(paid_amount),0) FROM semester_invoices) AS revenue,
          (SELECT COALESCE(SUM(amount),0) FROM university_expenses) AS expenses
      `),
      pool.query(`
        SELECT p.unit_code, p.unit_name,
          (SELECT COUNT(*)::int FROM institutional_appointments a2
             JOIN organizational_units ou2 ON ou2.id = a2.organizational_unit_id
            WHERE ou2.parent_unit_id = p.id AND a2.status='active') AS directorates
          FROM organizational_units p
          WHERE p.unit_type='vice_rectorate'
          ORDER BY p.unit_code
      `).catch(() => ({ rows: [] })),
      pool.query(`
        SELECT ou.unit_code, ou.unit_name, u.full_name AS director_name, a.status
          FROM organizational_units ou
          LEFT JOIN institutional_appointments a ON a.organizational_unit_id = ou.id AND a.status='active'
          LEFT JOIN users u ON u.id = a.user_id
         WHERE ou.unit_type='directorate'
         ORDER BY ou.unit_name
         LIMIT 25
      `),
      pool.query(`
        SELECT COUNT(*)::int AS pending FROM institutional_appointments WHERE status='pending'
      `).catch(() => ({ rows: [{ pending: 0 }] }))
    ]);

    const rectorKPI = {
      students: rectorStats.rows[0].students,
      faculties: rectorStats.rows[0].faculties,
      departments: rectorStats.rows[0].departments,
      academic_staff: rectorStats.rows[0].academic_staff,
      directors: rectorStats.rows[0].directors,
      revenue: Number(rectorStats.rows[0].revenue || 0),
      expenses: Number(rectorStats.rows[0].expenses || 0),
      net: Number(rectorStats.rows[0].revenue || 0) - Number(rectorStats.rows[0].expenses || 0),
      vr_count: vrBreakdown.rows.length,
      directorate_count: directorateList.rows.length,
      pending_appointments: pendingDecisions.rows[0].pending
    };

    // Enrich currentUser with the primary appointment's position info
    const primaryAppt = appointments[0] || {};
    const enrichedUser = {
      ...currentUser,
      position_code: primaryAppt.position_code || null,
      position_title: primaryAppt.position_title || null,
      portfolio_title: primaryAppt.portfolio_title || null,
      appointment_reference: primaryAppt.appointment_reference || null
    };

    // Fetch dynamic menu from DB
    const menuRows = await req.app.locals.pool.query('SELECT * FROM portal_menu_items WHERE is_active=true ORDER BY group_name, sort_order').catch(() => ({ rows: [] }));

    return res.render('rectorate-portal', {
      menuItems: menuRows.rows,
      user: enrichedUser,
      appointments,
      permissions,
      executiveOverview,
      rectorKPI,
      vrBreakdown: vrBreakdown.rows,
      directoratesList: directorateList.rows
    });
  } catch (err) {
    console.error('Shared Rectorate Portal Error:', err);
    return res.status(500).send('Unable to load the Rectorate Portal.');
  }
});

// ==========================================
// RECTORATE DIRECTIVES MODULE
// ==========================================

// 1. View Directives Dashboard
app.get('/sis/rectorate-portal/directives', requireRole('rectorate'), async (req, res) => {
  try {
    const kpis = await pool.query(`
      SELECT 
        COUNT(*) FILTER (WHERE status = 'pending_acknowledgment' OR status = 'in_progress') as active,
        COUNT(*) FILTER (WHERE deadline < CURRENT_DATE AND status NOT IN ('completed', 'cancelled')) as overdue,
        COUNT(*) FILTER (WHERE status = 'pending_acknowledgment') as awaiting_ack,
        COUNT(*) FILTER (WHERE status = 'completed') as completed
      FROM public.rectorate_directives
    `);

    const directives = await pool.query(`
      SELECT d.*, u.unit_name as target_unit_name, usr.full_name as issued_by_name
      FROM public.rectorate_directives d
      LEFT JOIN public.organizational_units u ON d.target_unit_id = u.id
      LEFT JOIN public.users usr ON d.issued_by = usr.id
      ORDER BY d.issued_at DESC
    `);

    const targetUnits = await pool.query(`
      SELECT id, unit_name FROM public.organizational_units 
      WHERE unit_type IN ('directorate', 'executive_office')
      ORDER BY unit_name ASC
    `);

    res.render('rectorate-directives', {
      user: req.session.user,
      menuItems: req.menuItems || [],
      kpis: kpis.rows[0],
      directives: directives.rows,
      targetUnits: targetUnits.rows,
      flash: req.session.flash
    });
    req.session.flash = null;

  } catch (err) {
    console.error('Directives Dashboard Error:', err);
    res.status(500).send('Error loading directives module.');
  }
});

// 2. Issue New Directive
app.post('/sis/rectorate-portal/directives/issue', requireRole('rectorate'), async (req, res) => {
  try {
    const { target_unit_id, subject, body, priority, deadline } = req.body;
    const issued_by = req.session.user.id;

    const result = await pool.query(`
      INSERT INTO public.rectorate_directives 
      (target_unit_id, subject, body, priority, deadline, issued_by)
      VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, reference_number
    `, [target_unit_id, subject, body, priority || 'Normal', deadline || null, issued_by]);

    const directiveId = result.rows[0].id;
    const refNumber = result.rows[0].reference_number;

    const targetUser = await pool.query(`
      SELECT user_id FROM public.institutional_appointments 
      WHERE organizational_unit_id = $1 AND status = 'active' LIMIT 1
    `, [target_unit_id]);

    if (targetUser.rows.length > 0) {
      const targetUserId = targetUser.rows[0].user_id;
      
      await pool.query(`
        INSERT INTO public.notifications (user_id, title, message, is_read)
        VALUES ($1, 'New Rectorate Directive Issued', $2, 0)
      `, [targetUserId, `You have received a new formal directive (${refNumber}): ${subject}`]);

      await pool.query(`
        INSERT INTO public.messages (sender_id, receiver_id, subject, body, is_read)
        VALUES ($1, $2, $3, $4, 0)
      `, [issued_by, targetUserId, `[DIRECTIVE] ${refNumber}: ${subject}`, body]);
    }

    req.session.flash = { success: `Directive ${refNumber} issued successfully.` };
    res.redirect('/sis/rectorate-portal/directives');

  } catch (err) {
    console.error('Issue Directive Error:', err);
    req.session.flash = { error: 'Failed to issue directive.' };
    res.redirect('/sis/rectorate-portal/directives');
  }
});

// 3. Update Directive Status (Acknowledge / Complete)
app.post('/sis/rectorate-portal/directives/:id/status', requireRole('rectorate'), async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;

    await pool.query(`
      UPDATE public.rectorate_directives 
      SET status = $1, completed_at = CASE WHEN $1 = 'completed' THEN NOW() ELSE completed_at END
      WHERE id = $2
    `, [status, id]);

    req.session.flash = { success: 'Directive status updated.' };
    res.redirect('/sis/rectorate-portal/directives');
  } catch (err) {
    console.error('Update Directive Status Error:', err);
    res.redirect('/sis/rectorate-portal/directives');
  }
});

// ==========================================

// RECTORATE DASHBOARD AND UNIVERSITY BROADCAST
// -----------------------------------------------------
app.get('/sis/rectorate', requireRole('rectorate'), (req, res) => {
  return res.redirect('/sis/rectorate-portal');
});

app.post('/sis/rectorate/broadcast', requireRole('rectorate'), async (req, res) => {
  try {
    if (!isValidSessionCsrfToken(req, req.body._csrf)) {
      req.flash('error', 'Your form security token is invalid or expired. Please try again.');
      return res.redirect('/sis/rectorate-portal');
    }
    const title = String(req.body.title || '').trim();
    const message = String(req.body.message || '').trim();

    if (!title || title.length > 200 || !message || message.length > 10000) {
      req.flash('error', 'Please provide a valid title and announcement message.');
      return res.redirect('/sis/rectorate-portal');
    }

    await institutionalAuthorization.withActorTransaction(
      pool,
      req.session.user,
      async (client, identity) => {
        await institutionalAuthorization.assertInstitutionalPermission(
          client,
          identity.id,
          'communication.broadcast'
        );

        await client.query(
          `INSERT INTO public.global_announcements (title, message)
           VALUES ($1, $2)`,
          [title, message]
        );
      }
    );

    req.flash('success', 'University announcement published.');
    return res.redirect('/sis/rectorate-portal');
  } catch (err) {
    if (err instanceof institutionalAuthorization.InstitutionalAuthorizationError) {
      req.flash('error', 'You are not authorized to publish university-wide announcements.');
      return res.redirect('/sis/rectorate-portal');
    }

    console.error('Rectorate Broadcast Error:', err);
    req.flash('error', 'Unable to publish the university announcement.');
    return res.redirect('/sis/rectorate-portal');
  }
});



// ============================================
// --- SECURE LEADERSHIP ACCOUNT ACTIVATION ---
// ============================================

const activationRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  handler: (req, res) => res.status(429).send(
    'Too many activation attempts. Please wait 15 minutes.'
  )
});

const hashActivationToken = (token) =>
  crypto.createHash('sha256').update(token).digest('hex');

const escapeActivationHtml = (value) =>
  String(value || '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;',
    '"': '&quot;', "'": '&#39;'
  }[character]));

// Send a single-use, 24-hour activation link to an eligible inactive account.
async function sendLeadershipActivationEmail(user) {
  if (!user || !user.id || !user.email) {
    throw new Error('Account ID and email address are required.');
  }

  if (!process.env.APP_URL || !process.env.EMAIL_FROM ||
      !process.env.RESEND_API_KEY ||
      process.env.RESEND_API_KEY === 're_missing_key') {
    throw new Error('Activation email configuration is incomplete.');
  }

  const token = crypto.randomBytes(32).toString('base64url');
  const tokenHash = hashActivationToken(token);

  const updated = await pool.query(
    `UPDATE public.users
     SET activation_token_hash = $1,
         activation_token_expires_at = NOW() + INTERVAL '24 hours',
         activation_token_used_at = NULL
     WHERE id = $2
       AND is_active = 0
       AND must_change_password = TRUE`,
    [tokenHash, user.id]
  );

  if (updated.rowCount !== 1) {
    throw new Error('Account is not eligible for activation.');
  }

  const activationUrl =
    `${process.env.APP_URL.replace(/\/+$/, '')}/activate/${token}`;

  try {
    const result = await resend.emails.send({
      from: process.env.EMAIL_FROM,
      to: user.email,
      subject: 'Activate your LuxMind University account',
      text:
        `Hello ${user.full_name || 'User'},\n\n` +
        `Create your LuxMind password using this link within 24 hours:\n` +
        `${activationUrl}\n\n` +
        `If you did not expect this email, contact the Registrar.`,
      html: `
        <div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;padding:28px;color:#172b45">
          <h2 style="color:#123b68">LuxMind University</h2>
          <p>Hello <strong>${escapeActivationHtml(user.full_name || 'User')}</strong>,</p>
          <p>Your university account has been prepared. Use the secure button below to create your personal password and activate it.</p>
          <p style="margin:28px 0">
            <a href="${activationUrl}" style="background:#123b68;color:#fff;text-decoration:none;padding:14px 22px;border-radius:8px;display:inline-block">Activate my account</a>
          </p>
          <p>This link expires in 24 hours and can only be used once.</p>
          <p>If you were not expecting this message, contact the University Registrar.</p>
          <p>LuxMind University Registrar</p>
        </div>`
    });

    if (result && result.error) {
      throw new Error(result.error.message || 'Resend rejected the email.');
    }
  } catch (error) {
    await pool.query(
      `UPDATE public.users
       SET activation_token_hash = NULL,
           activation_token_expires_at = NULL
       WHERE id = $1 AND activation_token_hash = $2`,
      [user.id, tokenHash]
    );
    throw error;
  }

  return true;
}

app.get('/activate/:token', activationRateLimiter, async (req, res) => {
  try {
    const token = String(req.params.token || '');

    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) {
      return res.status(400).render('activate-account', {
        invalid: true, fullName: '', token: '', csrfToken: '', error: ''
      });
    }

    const result = await pool.query(
      `SELECT full_name
       FROM public.users
       WHERE activation_token_hash = $1
         AND activation_token_expires_at > NOW()
         AND activation_token_used_at IS NULL
         AND is_active = 0
         AND must_change_password = TRUE
       LIMIT 1`,
      [hashActivationToken(token)]
    );

    if (!result.rows.length) {
      return res.status(400).render('activate-account', {
        invalid: true, fullName: '', token: '', csrfToken: '', error: ''
      });
    }

    return res.render('activate-account', {
      invalid: false,
      fullName: result.rows[0].full_name,
      token,
      csrfToken: getSessionCsrfToken(req),
      error: ''
    });
  } catch (error) {
    console.error('Account activation page error:', error);
    return res.status(500).send('Unable to load the activation page.');
  }
});

app.post('/activate/:token', activationRateLimiter, async (req, res) => {
  const token = String(req.params.token || '');
  const password = req.body.password;
  const confirmPassword = req.body.confirmPassword;

  if (!isValidSessionCsrfToken(req, req.body._csrf)) {
    return res.status(403).send(
      'Invalid or expired security token. Reload the activation link.'
    );
  }

  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) {
    return res.status(400).send('Invalid or expired activation link.');
  }

  if (typeof password !== 'string' ||
      typeof confirmPassword !== 'string' ||
      password.length < 12 || password.length > 128 ||
      password !== confirmPassword) {
    return res.status(400).render('activate-account', {
      invalid: false,
      fullName: '',
      token,
      csrfToken: getSessionCsrfToken(req),
      error: 'Passwords must match and contain between 12 and 128 characters.'
    });
  }

  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');

    const tokenHash = hashActivationToken(token);
    const account = await client.query(
      `SELECT id
       FROM public.users
       WHERE activation_token_hash = $1
         AND activation_token_expires_at > NOW()
         AND activation_token_used_at IS NULL
         AND is_active = 0
         AND must_change_password = TRUE
       FOR UPDATE`,
      [tokenHash]
    );

    if (!account.rows.length) {
      await client.query('ROLLBACK');
      return res.status(400).send(
        'This activation link is invalid, expired, or already used.'
      );
    }

    const passwordHash = await bcrypt.hash(password, 12);

    await client.query(
      `UPDATE public.users
       SET password = $1,
           is_active = 1,
           must_change_password = FALSE,
           activation_token_hash = NULL,
           activation_token_expires_at = NULL,
           activation_token_used_at = NOW(),
           password_changed_at = NOW(),
           account_activated_at = NOW()
       WHERE id = $2`,
      [passwordHash, account.rows[0].id]
    );

    await client.query('COMMIT');
    req.flash('success', 'Your account has been activated. You can now sign in.');
    return res.redirect('/login');
  } catch (error) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (_) {}
    }
    console.error('Account activation submission error:', error);
    return res.status(500).send(
      'Unable to activate this account. Please contact the Registrar.'
    );
  } finally {
    if (client) client.release();
  }
});



// HOD Management Workspaces — dedicated GET/POST routes
const hodManagementRouter = require('./routes/hod-management')({ pool });
app.use('/sis/department-head/management', hodManagementRouter);
app.use('/sis/directorate-portal', require('./routes/directorate'));


// Rector Registrar Executive Workspace
app.use(
  '/sis/rectorate-portal/registrar',
  require('./routes/rector-registrar')({ pool, requireRole })
);

app.listen(PORT, () => {
  console.log(`✅ LuxMind SIS running on port ${PORT}`);
});