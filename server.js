const express = require('express');
const mongoose = require('mongoose');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.urlencoded({ extended: true, limit: '10mb' }));
app.use(express.json({ limit: '10mb' }));
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

const MONGO_URI = process.env.MONGO_URI;
mongoose.connect(MONGO_URI)
    .then(() => console.log("Connected to Permanent Cloud Database!"))
    .catch(err => console.error("Database connection error:", err));

// --- PWA INSTALL ROUTES ---
app.get('/manifest.json', (req, res) => {
    res.json({
        name: "MR.Landlord Rental Manager",
        short_name: "MR.Landlord",
        start_url: "/",
        display: "standalone",
        background_color: "#f3f4f6",
        theme_color: "#2563eb",
        icons: [
            {
                src: "https://cdn-icons-png.flaticon.com/512/602/602175.png",
                sizes: "512x512",
                type: "image/png",
                purpose: "any maskable"
            },
            {
                src: "https://cdn-icons-png.flaticon.com/512/602/602175.png",
                sizes: "192x192",
                type: "image/png"
            }
        ]
    });
});

app.get('/sw.js', (req, res) => {
    res.setHeader('Content-Type', 'application/javascript');
    res.send(`
        self.addEventListener('install', (e) => self.skipWaiting());
        self.addEventListener('activate', (e) => self.clients.claim());
        self.addEventListener('fetch', (e) => {});
    `);
});

// Cloud Schemas
const SettingsSchema = new mongoose.Schema({
    passcode: String,
    landlord_name: String,
    upi_id: { type: String, default: "" },
    qr_image: { type: String, default: "" }
});
const Settings = mongoose.model('Settings', SettingsSchema);

const HistoryItemSchema = new mongoose.Schema({
    entry_id: { type: String, default: () => `${Date.now()}_${Math.random().toString(36).slice(2, 8)}` },
    created_at_ist: { type: String, default: "" }, // Format: "YYYY-MM-DD" in IST
    date: String,
    note: String,
    amount: Number,
    type: { type: String },
    collector: String,
    payment_mode: { type: String, default: "Cash" }
}, { _id: false });

const AuditLogSchema = new mongoose.Schema({
    action: String,
    target_date: String,
    details: String,
    modified_at: String
}, { _id: false });

const TenantSchema = new mongoose.Schema({
    name: String,
    room: String,
    phone: String,
    monthly_rent: { type: Number, default: 0 },
    due: { type: Number, default: 0 },
    advance: { type: Number, default: 0 },
    last_rent_month: { type: String, default: "" },
    history: [HistoryItemSchema],
    audit_logs: { type: [AuditLogSchema], default: [] }
});
const Tenant = mongoose.model('Tenant', TenantSchema);

// IST Date Helpers
const getISTNow = () => new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));

const getCurrentISTDateStr = () => {
    const now = getISTNow();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
};

const getCurrentISTTimestampLabel = () => {
    return new Date().toLocaleString('en-IN', {
        timeZone: 'Asia/Kolkata',
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
    });
};

const getCurrentYearMonth = () => {
    const now = getISTNow();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
};

const applyCharge = (tenant, chargeAmount) => {
    if (tenant.advance > 0) {
        if (tenant.advance >= chargeAmount) {
            tenant.advance -= chargeAmount;
        } else {
            const remainingDue = chargeAmount - tenant.advance;
            tenant.advance = 0;
            tenant.due += remainingDue;
        }
    } else {
        tenant.due += chargeAmount;
    }
};

const applyPayment = (tenant, paymentAmount) => {
    if (tenant.due > 0) {
        if (tenant.due >= paymentAmount) {
            tenant.due -= paymentAmount;
        } else {
            const extraAdvance = paymentAmount - tenant.due;
            tenant.due = 0;
            tenant.advance += extraAdvance;
        }
    } else {
        tenant.advance += paymentAmount;
    }
};

const revertHistoryBalance = (tenant, item) => {
    const amt = Number(item.amount) || 0;
    if (amt <= 0) return;

    if (item.type === 'payment') {
        if (tenant.advance >= amt) {
            tenant.advance -= amt;
        } else {
            const leftToPullFromDue = amt - tenant.advance;
            tenant.advance = 0;
            tenant.due += leftToPullFromDue;
        }
    } else if (item.type === 'charge') {
        if (tenant.due >= amt) {
            tenant.due -= amt;
        } else {
            const leftToRestoreAdvance = amt - tenant.due;
            tenant.due = 0;
            tenant.advance += leftToRestoreAdvance;
        }
    }
};

const reconcileExistingBalance = (tenant) => {
    if (tenant.due > 0 && tenant.advance > 0) {
        if (tenant.advance >= tenant.due) {
            tenant.advance -= tenant.due;
            tenant.due = 0;
        } else {
            tenant.due -= tenant.advance;
            tenant.advance = 0;
        }
        return true;
    }
    return false;
};

const syncMonthlyRent = async () => {
    const currentYM = getCurrentYearMonth();
    const todayIST = getCurrentISTDateStr();
    const [curYear, curMonth] = currentYM.split('-').map(Number);
    const tenants = await Tenant.find();

    for (const tenant of tenants) {
        let modified = reconcileExistingBalance(tenant);

        for (const h of tenant.history) {
            if (!h.entry_id) {
                h.entry_id = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
                modified = true;
            }
        }

        if (!tenant.last_rent_month) {
            tenant.last_rent_month = currentYM;
            modified = true;
        } else if (tenant.last_rent_month < currentYM && tenant.monthly_rent > 0) {
            let [lastYear, lastMonth] = tenant.last_rent_month.split('-').map(Number);

            while (lastYear < curYear || (lastYear === curYear && lastMonth < curMonth)) {
                lastMonth++;
                if (lastMonth > 12) {
                    lastMonth = 1;
                    lastYear++;
                }

                const monthDate = new Date(lastYear, lastMonth - 1, 1);
                const monthLabel = monthDate.toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
                const dateStr = monthDate.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

                applyCharge(tenant, tenant.monthly_rent);

                tenant.history.push({
                    entry_id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
                    created_at_ist: todayIST,
                    date: dateStr,
                    note: `Auto Monthly Rent (${monthLabel})`,
                    amount: tenant.monthly_rent,
                    type: 'charge',
                    collector: 'System Auto',
                    payment_mode: 'Auto'
                });
            }
            tenant.last_rent_month = currentYM;
            modified = true;
        }

        if (modified) {
            await tenant.save();
        }
    }
};

const formatDoc = (doc) => {
    if (!doc) return null;
    const obj = doc.toObject();
    obj.id = obj._id.toString();
    return obj;
};

const renderDashboard = async (res, { activeTenant = null, history = [], notice = null, modAlert = null } = {}) => {
    await syncMonthlyRent();
    const settings = await Settings.findOne();
    const rawTenants = await Tenant.find();
    const tenants = rawTenants.map(formatDoc);
    res.render('dashboard', {
        settings,
        tenants,
        activeTenant,
        history,
        todayIST: getCurrentISTDateStr(),
        notice,
        modAlert
    });
};

// Routes
app.get('/', async (req, res) => {
    try {
        const settings = await Settings.findOne();
        if (!settings) {
            res.render('setup');
        } else {
            await syncMonthlyRent();
            const rawTenants = await Tenant.find();
            const tenants = rawTenants.map(formatDoc);
            res.render('login', { settings, tenants, error: null });
        }
    } catch (err) {
        res.status(500).send("Database starting up... please refresh in 5 seconds.");
    }
});

app.post('/setup', async (req, res) => {
    await Settings.create({
        passcode: req.body.passcode,
        landlord_name: req.body.landlord_name
    });
    res.redirect('/');
});

app.post('/settings/qr', async (req, res) => {
    const settings = await Settings.findOne();
    if (settings) {
        if (req.body.upi_id !== undefined) settings.upi_id = req.body.upi_id.trim();
        if (req.body.qr_image) settings.qr_image = req.body.qr_image;
        await settings.save();
    }
    const returnUrl = req.body.return_to || '/app';
    res.redirect(returnUrl);
});

app.post('/dashboard', async (req, res) => {
    const settings = await Settings.findOne();
    const rawTenants = await Tenant.find();
    const tenants = rawTenants.map(formatDoc);
    if (settings && settings.passcode === req.body.passcode) {
        await renderDashboard(res);
    } else {
        res.render('login', { error: 'Incorrect Passcode / गलत पासकोड', settings, tenants });
    }
});

app.get('/app', async (req, res) => {
    await renderDashboard(res);
});

app.get('/lock', (req, res) => {
    res.redirect('/');
});

app.post('/tenant/add', async (req, res) => {
    await Tenant.create({
        name: req.body.name,
        room: req.body.room,
        phone: req.body.phone,
        monthly_rent: parseInt(req.body.monthly_rent) || 0,
        due: parseInt(req.body.initial_due) || 0,
        advance: 0,
        last_rent_month: getCurrentYearMonth(),
        history: [],
        audit_logs: []
    });
    res.redirect('/app');
});

app.post('/tenant/delete/:id', async (req, res) => {
    await Tenant.findByIdAndDelete(req.params.id);
    res.redirect('/app');
});

app.get('/tenant/:id', async (req, res) => {
    const rawActive = await Tenant.findById(req.params.id);
    const activeTenant = formatDoc(rawActive);
    const history = activeTenant ? [...activeTenant.history].reverse() : [];
    const notice = req.query.notice ? decodeURIComponent(req.query.notice) : null;
    const modAlert = req.query.modAlert ? decodeURIComponent(req.query.modAlert) : null;
    await renderDashboard(res, { activeTenant, history, notice, modAlert });
});

app.post('/tenant/:id/transaction', async (req, res) => {
    const tenant = await Tenant.findById(req.params.id);
    if (!tenant) return res.redirect('/app');

    reconcileExistingBalance(tenant);

    const numAmount = parseInt(req.body.amount) || 0;
    const txType = req.body.type;
    const paymentMode = req.body.payment_mode || 'Cash';
    const todayIST = getCurrentISTDateStr();

    if (txType === 'payment') {
        applyPayment(tenant, numAmount);
    } else {
        applyCharge(tenant, numAmount);
    }

    const d = req.body.tx_date || getISTNow().getDate();
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const m = req.body.tx_month || months[getISTNow().getMonth()];
    const y = req.body.tx_year || getISTNow().getFullYear();
    const dateStr = `${d} ${m} ${y}`;

    const baseNote = req.body.note ? req.body.note.trim() : `${m} ${y} ${txType === 'payment' ? 'Payment' : 'Charge'}`;
    const finalNote = txType === 'payment' ? `${baseNote} [Paid via ${paymentMode}]` : baseNote;

    tenant.history.push({
        entry_id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        created_at_ist: todayIST,
        date: dateStr,
        note: finalNote,
        amount: numAmount,
        type: txType,
        collector: req.body.collector,
        payment_mode: paymentMode
