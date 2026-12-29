require('dotenv').config();

const express = require('express');
const nodemailer = require('nodemailer');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const helmet = require('helmet');
const { renderEmail, escapeHtml } = require('./email-template');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { initializeApp, cert } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');

// Cloud Run sets K_SERVICE. There the server logs in to Firebase with its own
// Google account, so no key file is needed. On your computer it uses serviceAccountKey.json.
const isCloudRun = Boolean(process.env.K_SERVICE);
const keyFile = path.join(__dirname, 'serviceAccountKey.json');

if (!isCloudRun && fs.existsSync(keyFile)) {
    initializeApp({ credential: cert(require(keyFile)) });
} else {
    initializeApp();
}
const db = getFirestore();

// Configure Nodemailer transporter using Gmail SMTP.
// EMAIL_USER and EMAIL_PASS come from .env. Never write the password in this file.
const transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: {
        user: process.env.EMAIL_USER,
        pass: process.env.EMAIL_PASS
    }
});

// Only these websites may call the API from a browser.
// Set ALLOWED_ORIGIN in .env or on Cloud Run (comma-separated) to change it.
const allowedOrigins = (process.env.ALLOWED_ORIGIN || 'https://bluebound-ink.com,https://www.bluebound-ink.com')
    .split(',')
    .map(origin => origin.trim());

const app = express();

// Cloud Run sits behind a Google proxy; trust it so we see the real visitor IP and https
app.set('trust proxy', 1);
// Safe browser headers (and no "X-Powered-By: Express" label).
// No Content-Security-Policy here: the API only returns JSON and redirects, and locally
// the server also shows the website, whose pages use inline scripts and styles.
// Cross-origin reads stay allowed because the website calls this API from another address.
app.use(helmet({
    contentSecurityPolicy: false,
    crossOriginResourcePolicy: { policy: 'cross-origin' }
}));
app.use(cors({ origin: allowedOrigins }));
app.use(express.json({ limit: '10kb' }));

// Speed limits, so bots cannot use the forms to send lots of email
const formLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 5,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, error: 'Too many tries. Please wait 15 minutes.', message: 'Too many tries. Please wait 15 minutes.' }
});
const linkLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: true, legacyHeaders: false });

// On your computer the server also shows the website, so you can test everything at
// http://127.0.0.1:3000. On Cloud Run it is only the API (the website is on GitHub Pages).
if (!isCloudRun) {
    // Only public website files. Never serve serviceAccountKey.json, .env, server.js,
    // scripts/ or node_modules/. (.json files are not served at all.)
    const publicFile = /\.(html|css|js|svg|webp|jpe?g|png|gif|ico|pdf|txt)$/i;
    const privatePath = /^\/(server\.js|node_modules|scripts)(\/|$)/i;
    app.use((req, res, next) => {
        const hasExtension = /\.[a-z0-9]+$/i.test(req.path);
        if (privatePath.test(req.path) || (hasExtension && !publicFile.test(req.path))) {
            return res.status(404).send('Not found');
        }
        next();
    }, express.static(__dirname, { dotfiles: 'ignore' }));
}

// The email I get when a reader recommends a book. Everything they typed is escaped.
function recommendationEmail(bookInfo, comment, tag) {
  const note = comment
    ? `<p style="margin: 22px 0 0 0; font-style: italic;">&ldquo;${escapeHtml(comment).replace(/\r?\n/g, '<br>')}&rdquo;</p>`
    : '';
  return renderEmail({
    siteUrl: process.env.SITE_URL || 'https://bluebound-ink.com',
    preheader: bookInfo,
    heading: 'A new book recommendation',
    bodyHtml: `<p style="margin: 0; font-size: 26px; line-height: 1.35;">${escapeHtml(bookInfo)}</p><p style="margin: 10px 0 0 0; color: #d4af37; font-size: 16px;">#${escapeHtml(tag)}</p>${note}`,
    footerHtml: 'Sent from the Mail Note box on your website.'
  });
}

app.post('/api/recommendations', formLimiter, async (req, res) => {
  const { bookInfo, comment, tag } = req.body;

  if (!bookInfo) {
    return res.status(400).json({ error: 'Title & Author are required.' });
  }

  // Only plain text is accepted (not objects or lists)
  if (typeof bookInfo !== 'string' || (comment != null && typeof comment !== 'string') || (tag != null && typeof tag !== 'string')) {
    return res.status(400).json({ error: 'Invalid input.' });
  }

  if (bookInfo.length > 200 || (comment || '').length > 2000 || (tag || '').length > 50) {
    return res.status(400).json({ error: 'Your note is too long.' });
  }

  // The tag goes into the email subject: keep it to one short line, no line breaks
  const cleanTag = (tag || 'none').replace(/[\r\n\t]+/g, ' ').trim() || 'none';

  const mailOptions = {
    from: '"Bluebound Ink Reader" <bluebound.ink@gmail.com>',
    to: 'bluebound.ink@gmail.com',
    subject: `New Book Recommendation [${cleanTag}]`,
    text: `You received a new recommendation!\n\nTag: #${cleanTag}\nBook: ${bookInfo}\nNotes: ${comment || 'N/A'}`,
    html: recommendationEmail(bookInfo, comment, cleanTag)
  };

  try {
    await transporter.sendMail(mailOptions);
    return res.status(200).json({ success: true, message: 'Recommendation sent!' });
  } catch (error) {
    console.error('Email error:', error);
    return res.status(500).json({ error: 'Failed to send email.' });
  }
});

// ---------- Subscribe (confirm by email, one subscription per email) ----------
//
// 1. POST /api/subscribe saves the email as "pending" and sends a "confirm" email.
// 2. GET /api/confirm?token=... marks it "confirmed" and sends the welcome email.
// 3. GET /api/unsubscribe?token=... removes the email from the list.
// Subscribers saved before this change have no status; they count as confirmed.

const SITE_URL = process.env.SITE_URL || 'https://bluebound-ink.com';
const RESEND_CONFIRM_AFTER_MS = 60 * 60 * 1000; // send the confirm email again only after 1 hour

const subscribers = db.collection('subscribers');

function normalizeEmail(email) {
    return String(email).trim().toLowerCase();
}

function newToken() {
    return crypto.randomBytes(24).toString('hex');
}

// Public address of this server, used in email links
function apiUrl(req) {
    return `${req.protocol}://${req.get('host')}`;
}

function isConfirmed(data) {
    return !data.status || data.status === 'confirmed';
}

async function findByToken(token) {
    if (typeof token !== 'string' || !/^[a-f0-9]{48}$/.test(token)) return null;
    const snapshot = await subscribers.where('token', '==', token).limit(1).get();
    return snapshot.empty ? null : snapshot.docs[0];
}

// Returns true if a confirmed subscriber was removed
async function removeByEmail(email) {
    // New entries use the address as their id; older ones may only have it as a field
    const byId = await subscribers.doc(email).get();
    const older = await subscribers.where('email', '==', email).get();
    const wasSubscribed = [byId, ...older.docs].some(doc => doc.exists !== false && doc.data() && isConfirmed(doc.data()));
    await subscribers.doc(email).delete();
    await Promise.all(older.docs.map(doc => doc.ref.delete()));
    console.log('Unsubscribe by address requested');
    return wasSubscribed;
}

async function sendGoodbye(email) {
    const siteUrl = SITE_URL;
    try {
        await transporter.sendMail({
            from: { name: 'Bluebound Ink', address: process.env.EMAIL_USER },
            to: email,
            subject: "You're unsubscribed from Bluebound Ink",
            text: `Your address has been removed from the Bluebound Ink list. You will not get more emails.\n\nIf this was not you, you can subscribe again: ${siteUrl}`,
            html: renderEmail({
                siteUrl,
                preheader: 'Your address has been removed from the list.',
                heading: "You're unsubscribed",
                bodyHtml: '<p style="margin: 0;">Your address has been removed from the list, and you will not get more emails from Bluebound Ink. Thank you for reading along.</p>',
                button: { label: 'SUBSCRIBE AGAIN', url: siteUrl },
                noteHtml: 'If you did not ask for this, you can subscribe again at any time.',
                footerHtml: 'This is the last email you will get from the list.'
            })
        });
    } catch (error) {
        // The address is already removed; a failed goodbye must not look like a failed unsubscribe
        console.error('Goodbye email error:', error);
    }
}

app.post('/api/subscribe', formLimiter, async (req, res) => {
    try {
        const { email } = req.body;

        if (!email) {
            return res.status(400).json({ success: false, message: "Email is required." });
        }

        // Simple check so the server does not send mail to nonsense addresses
        if (typeof email !== 'string' || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
            return res.status(400).json({ success: false, message: "Please enter a valid email address." });
        }

        const cleanEmail = normalizeEmail(email);
        const subscriberRef = subscribers.doc(cleanEmail);
        const existing = await subscriberRef.get();

        if (existing.exists) {
            const data = existing.data();

            if (isConfirmed(data)) {
                return res.status(200).json({ success: true, message: "You're already subscribed. Thank you!" });
            }

            const lastSent = Date.parse(data.confirmSentAt || 0);
            if (Date.now() - lastSent < RESEND_CONFIRM_AFTER_MS) {
                return res.status(200).json({
                    success: true,
                    message: "We already sent you a confirmation email. Please check your inbox (and spam folder)."
                });
            }
        }

        const token = existing.exists && existing.data().token ? existing.data().token : newToken();
        const now = new Date().toISOString();

        await subscriberRef.set({
            email: cleanEmail,
            status: 'pending',
            token: token,
            subscribedAt: existing.exists ? existing.data().subscribedAt || now : now,
            confirmSentAt: now
        });

        const confirmLink = pageLink('confirm', token);
        const removeLink = pageLink('unsubscribe', token);

        await transporter.sendMail({
            from: { name: 'Bluebound Ink', address: process.env.EMAIL_USER },
            to: cleanEmail,
            subject: 'Please confirm your subscription to Bluebound Ink',
            headers: oneClickHeaders(req, token),
            text: `Please confirm your subscription to Bluebound Ink:\n\n${confirmLink}\n\nIf you did not subscribe, ignore this email. You will not hear from us again.\n\nNot you? Remove this address: ${removeLink}`,
            html: renderEmail({
                siteUrl: SITE_URL,
                preheader: 'Tap the button to confirm your subscription.',
                heading: 'One more step',
                bodyHtml: '<p style="margin: 0;">Please confirm that you want occasional notes from Bluebound Ink: new book reviews and the odd bit of news.</p>',
                button: { label: 'CONFIRM SUBSCRIPTION', url: confirmLink },
                noteHtml: `If you did not subscribe, just ignore this email. You will not hear from us again.<br><br>Not you? <a href="${removeLink}" style="color: #b9b3a6; text-decoration: underline;">Remove my address</a>`
            })
        });
        console.log(`Confirmation email sent: ${cleanEmail}`);

        return res.status(200).json({
            success: true,
            message: "Almost done! Check your inbox and click the link to confirm."
        });

    } catch (error) {
        console.error("Subscription or Email Error:", error);
        res.status(500).json({ success: false, message: "Something went wrong. Please try again later." });
    }
});

// Links in emails open a page on the website (/subscribe/confirm.html or unsubscribe.html) that
// shows a button. Only a click on that button calls the POST endpoints below, so email scanners
// that open links in advance cannot confirm or remove anyone by accident.
function pageLink(page, token) {
    return `${SITE_URL}/subscribe/${page}.html?token=${token}`;
}

// Lets Gmail and others offer their own one-click "Unsubscribe" (RFC 8058)
function oneClickHeaders(req, token) {
    return {
        'List-Unsubscribe': `<${apiUrl(req)}/api/unsubscribe?token=${token}>`,
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click'
    };
}

const validToken = token => typeof token === 'string' && /^[a-f0-9]{48}$/.test(token);

// Old emails already sent contain direct links to these addresses. Opening them only sends the
// visitor to the button page and changes nothing.
app.get('/api/confirm', linkLimiter, (req, res) => {
    if (validToken(req.query.token)) return res.redirect(pageLink('confirm', req.query.token));
    return res.redirect(`${SITE_URL}/subscribe/confirmed.html?status=invalid`);
});

app.get('/api/unsubscribe', linkLimiter, (req, res) => {
    if (validToken(req.query.token)) return res.redirect(pageLink('unsubscribe', req.query.token));
    return res.redirect(`${SITE_URL}/subscribe/unsubscribed.html?status=invalid`);
});

app.post('/api/confirm', linkLimiter, async (req, res) => {
    try {
        const doc = await findByToken(req.body && req.body.token);
        if (!doc) {
            return res.status(400).json({ success: false, status: 'invalid' });
        }

        const data = doc.data();
        if (data.status === 'pending') {
            await doc.ref.update({ status: 'confirmed', confirmedAt: new Date().toISOString() });

            await transporter.sendMail({
                from: { name: 'Bluebound Ink', address: process.env.EMAIL_USER },
                to: data.email,
                subject: 'Welcome to Bluebound Ink',
                headers: oneClickHeaders(req, data.token),
                text: `Thank you for subscribing to Bluebound Ink.\n\nTo unsubscribe: ${pageLink('unsubscribe', data.token)}`,
                html: renderEmail({
                    siteUrl: SITE_URL,
                    preheader: 'You are on the list. New reviews will arrive here.',
                    heading: 'Welcome to Bluebound Ink',
                    bodyHtml: '<p style="margin: 0;">Thank you for subscribing. When a new book review goes up, you will get a short note with a link to read it. No spam, and never more than a few emails a month.</p>',
                    button: { label: 'VISIT THE READING LOG', url: `${SITE_URL}/books.html` },
                    unsubscribeLink: pageLink('unsubscribe', data.token)
                })
            });
            console.log(`Subscriber confirmed: ${data.email}`);
        }

        return res.json({ success: true });
    } catch (error) {
        console.error("Confirm Error:", error);
        return res.status(500).json({ success: false, status: 'error' });
    }
});

// Also used by the mail provider's one-click Unsubscribe (token in the address, form body ignored)
app.post('/api/unsubscribe', linkLimiter, async (req, res) => {
    try {
        // The website form sends only an email address
        if (!req.query.token && req.body && req.body.email !== undefined) {
            const { email } = req.body;
            if (typeof email !== 'string' || email.length > 254 || !/^[^\s@/]+@[^\s@/]+\.[^\s@/]+$/.test(email.trim())) {
                return res.status(400).json({ success: false, status: 'bad-email' });
            }
            const address = normalizeEmail(email);
            if (await removeByEmail(address)) await sendGoodbye(address);
            // Same answer whether or not it was on the list, so nobody can check who subscribes
            return res.json({ success: true });
        }

        const doc = await findByToken(req.query.token || (req.body && req.body.token));
        if (!doc) {
            return res.status(400).json({ success: false, status: 'invalid' });
        }
        const removed = doc.data();
        await doc.ref.delete();
        console.log(`Subscriber removed: ${removed.email}`);
        if (removed.email && isConfirmed(removed)) await sendGoodbye(removed.email);
        return res.json({ success: true });
    } catch (error) {
        console.error("Unsubscribe Error:", error);
        return res.status(500).json({ success: false, status: 'error' });
    }
});

const PORT = process.env.PORT || 3000;
// On your computer listen only on this machine, not on the whole network
app.listen(PORT, isCloudRun ? undefined : '127.0.0.1', () => {
    console.log(`Server running on http://127.0.0.1:${PORT}`);
});