const express = require('express');
const path = require('path');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const { createClient } = require('@libsql/client');

const app = express();

// Inisialisasi Client Turso (LibSQL Cloud)
// Menggunakan URL standar Turso Cloud tanpa suffix region aws
const db = createClient({
  url: process.env.TURSO_DATABASE_URL || 'libsql://posburgerban-dimassyafilacorp-max.turso.io',
  authToken: process.env.TURSO_AUTH_TOKEN || ''
});

// 1. Konfigurasi Session Storage (Serverless Context)
app.use(session({
  secret: process.env.SESSION_SECRET || 'burgerban-super-secret-key-2026',
  resave: false,
  saveUninitialized: false,
  cookie: { 
    secure: process.env.NODE_ENV === 'production',
    httpOnly: true,
    maxAge: 8 * 60 * 60 * 1000 // Sesi berlaku 8 Jam
  }
}));

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, '../public')));

// 2. Inisialisasi Skema Database Turso
async function initDB() {
  await db.execute(`
    CREATE TABLE IF NOT EXISTS users (
      username TEXT PRIMARY KEY,
      password TEXT,
      role TEXT
    );
  `);
  await db.execute(`
    CREATE TABLE IF NOT EXISTS inventory (
      ingredient TEXT PRIMARY KEY,
      qty INTEGER
    );
  `);
  await db.execute(`
    CREATE TABLE IF NOT EXISTS menu (
      id TEXT PRIMARY KEY,
      name TEXT,
      description TEXT,
      price INTEGER
    );
  `);

  // Migrasi aman untuk menambahkan kolom description jika tabel menu lama belum memilikinya
  try {
    await db.execute(`ALTER TABLE menu ADD COLUMN description TEXT;`);
  } catch (e) {
    // Abaikan error jika kolom description sudah ada
  }

  await db.execute(`
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      customerName TEXT,
      orderType TEXT,
      notes TEXT,
      items TEXT,
      total INTEGER,
      status TEXT,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // Inisialisasi User Default
  const adminCheck = await db.execute({
    sql: 'SELECT * FROM users WHERE username = ?',
    args: ['admin']
  });
  if (adminCheck.rows.length === 0) {
    const hashAdmin = await bcrypt.hash('admin123', 10);
    const hashKasir = await bcrypt.hash('kasir123', 10);
    await db.execute({
      sql: 'INSERT INTO users VALUES (?, ?, ?)',
      args: ['admin', hashAdmin, 'admin']
    });
    await db.execute({
      sql: 'INSERT INTO users VALUES (?, ?, ?)',
      args: ['kasir', hashKasir, 'kasir']
    });
  }

  // Inisialisasi Inventoris
  const invCheck = await db.execute('SELECT COUNT(*) as count FROM inventory');
  if (invCheck.rows[0].count === 0) {
    await db.execute("INSERT INTO inventory VALUES ('bun', 100), ('patty', 100), ('cheese', 100)");
  }

  // Inisialisasi Menu Default
  const menuCheck = await db.execute('SELECT COUNT(*) as count FROM menu');
  if (menuCheck.rows[0].count === 0) {
    await db.execute("INSERT INTO menu (id, name, description, price) VALUES ('M1', 'Classic Burger', 'Beef burger klasik dengan saus spesial', 25000), ('M2', 'Double Cheese Burger', 'Double patty dengan keju lumer', 38000)");
  }
}

// Middleware Inisialisasi Database
let isInitialized = false;
app.use(async (req, res, next) => {
  try {
    if (!isInitialized) {
      await initDB();
      isInitialized = true;
    }
    next();
  } catch (err) {
    console.error('❌ Error DB Turso:', err);
    res.status(500).json({ success: false, message: 'Gagal menghubungkan database cloud.', error: err.message });
  }
});

// Route Navigation Fallback
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, '../public', 'login.html'));
});

// RBAC Middleware (Role-Based Access Control)
function requireAuth(req, res, next) {
  if (req.session && req.session.user) return next();
  return res.status(401).json({ success: false, message: 'Akses ditolak. Silakan login!' });
}

function requireRole(role) {
  return (req, res, next) => {
    if (req.session && req.session.user && req.session.user.role === role) return next();
    return res.status(403).json({ success: false, message: 'Hak akses tidak mencukupi!' });
  };
}

// Helper Inventory Map
async function getInventoryMap() {
  const result = await db.execute('SELECT * FROM inventory');
  const invMap = {};
  result.rows.forEach(r => {
    invMap[r.ingredient] = r.qty;
  });
  return invMap;
}

// 3. API Endpoints Authentication
app.post('/api/login', async (req, res) => {
  const { username, password } = req.body;
  try {
    const result = await db.execute({
      sql: 'SELECT * FROM users WHERE username = ?',
      args: [username]
    });
    const user = result.rows[0];
    if (!user) return res.status(400).json({ success: false, message: 'Username tidak ditemukan!' });

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) return res.status(400).json({ success: false, message: 'Password salah!' });

    req.session.user = { username: user.username, role: user.role };
    res.json({ success: true, role: user.role, username: user.username });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Kesalahan Server', error: err.message });
  }
});

app.post('/api/logout', (req, res) => {
  req.session.destroy(err => {
    if (err) return res.status(500).json({ success: false, message: 'Gagal Logout' });
    res.clearCookie('connect.sid');
    res.json({ success: true, message: 'Berhasil Logout' });
  });
});

app.get('/api/me', (req, res) => {
  res.json({ loggedIn: !!(req.session && req.session.user), user: req.session?.user || null });
});

// 4. API Endpoints Operational
app.get('/api/menu', requireAuth, async (req, res) => {
  try {
    const menus = await db.execute('SELECT * FROM menu');
    res.json(menus.rows);
  } catch (err) {
    res.status(500).json({ success: false, message: 'Gagal mengambil data menu', error: err.message });
  }
});

// Endpoint Tambah Menu Baru (Khusus Admin)
app.post('/api/menu', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const { id, name, description, price } = req.body;

    if (!name || price === undefined || price === null || price === '') {
      return res.status(400).json({ success: false, message: 'Nama dan harga menu wajib diisi!' });
    }

    const parsedPrice = parseInt(price, 10);
    if (isNaN(parsedPrice)) {
      return res.status(400).json({ success: false, message: 'Harga harus berupa angka!' });
    }

    const menuId = (id && String(id).trim() !== '') 
      ? String(id) 
      : 'M' + Date.now().toString().slice(-4);

    await db.execute({
      sql: 'INSERT INTO menu (id, name, description, price) VALUES (?, ?, ?, ?)',
      args: [menuId, String(name), description ? String(description) : '', parsedPrice]
    });

    return res.json({ success: true, message: 'Menu berhasil ditambahkan!', menuId });
  } catch (err) {
    console.error('❌ Gagal tambah menu:', err);
    return res.status(500).json({ 
      success: false, 
      message: 'Gagal menambah menu baru ke database', 
      error: err.message 
    });
  }
});

app.get('/api/initial-data', requireAuth, async (req, res) => {
  try {
    const invMap = await getInventoryMap();
    const rawOrders = await db.execute('SELECT * FROM orders ORDER BY createdAt DESC LIMIT 20');
    const parsedOrders = rawOrders.rows.map(o => ({
      ...o,
      items: typeof o.items === 'string' ? JSON.parse(o.items) : o.items
    }));
    res.json({ inventory: invMap, orders: parsedOrders });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Gagal memuat data awal', error: err.message });
  }
});

app.post('/api/orders', requireAuth, async (req, res) => {
  const { customerName, orderType, notes, items, total } = req.body;
  const orderId = 'BB-' + Date.now().toString().slice(-6) + Math.floor(10 + Math.random() * 90);

  try {
    if (Array.isArray(items)) {
      for (const item of items) {
        if (item.menuId === 'M1') {
          await db.execute({ sql: 'UPDATE inventory SET qty = qty - ? WHERE ingredient = "bun"', args: [item.quantity] });
          await db.execute({ sql: 'UPDATE inventory SET qty = qty - ? WHERE ingredient = "patty"', args: [item.quantity] });
        } else if (item.menuId === 'M2') {
          await db.execute({ sql: 'UPDATE inventory SET qty = qty - ? WHERE ingredient = "bun"', args: [item.quantity] });
          await db.execute({ sql: 'UPDATE inventory SET qty = qty - ? WHERE ingredient = "patty"', args: [item.quantity * 2] });
          await db.execute({ sql: 'UPDATE inventory SET qty = qty - ? WHERE ingredient = "cheese"', args: [item.quantity * 2] });
        }
      }
    }

    const orderData = {
      id: orderId,
      customerName: customerName || 'Pelanggan',
      orderType: orderType || 'Dine-In',
      notes: notes || '',
      items: items || [],
      total: parseInt(total, 10) || 0,
      status: 'PENDING'
    };

    await db.execute({
      sql: 'INSERT INTO orders (id, customerName, orderType, notes, items, total, status) VALUES (?, ?, ?, ?, ?, ?, ?)',
      args: [orderId, orderData.customerName, orderData.orderType, orderData.notes, JSON.stringify(orderData.items), orderData.total, 'PENDING']
    });

    res.json({ success: true, data: orderData });
  } catch (err) {
    console.error("Gagal simpan order:", err);
    res.status(500).json({ success: false, message: 'Gagal memproses pesanan', error: err.message });
  }
});

app.patch('/api/orders/:id/status', requireAuth, async (req, res) => {
  const { id } = req.params;
  const { status } = req.body;
  try {
    await db.execute({
      sql: 'UPDATE orders SET status = ? WHERE id = ?',
      args: [status, id]
    });
    res.json({ success: true, orderId: id, status });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Gagal mengedit status pesanan', error: err.message });
  }
});

app.delete('/api/orders/:id', requireAuth, requireRole('admin'), async (req, res) => {
  const { id } = req.params;
  try {
    const result = await db.execute({
      sql: 'DELETE FROM orders WHERE id = ?',
      args: [id]
    });
    
    if (result.rowsAffected === 0) {
      return res.status(404).json({ success: false, message: 'Pesanan tidak ditemukan' });
    }

    res.json({ success: true, message: `Pesanan ${id} berhasil dihapus` });
  } catch (err) {
    console.error(`Gagal menghapus order ${id}:`, err);
    res.status(500).json({ success: false, message: 'Gagal menghapus pesanan', error: err.message });
  }
});

app.post('/api/restock', requireAuth, requireRole('admin'), async (req, res) => {
  const { ingredient, qty } = req.body;
  const parsedQty = parseInt(qty, 10);

  if (!ingredient || isNaN(parsedQty) || parsedQty <= 0) {
    return res.status(400).json({ success: false, message: 'Bahan baku dan jumlah bernilai valid wajib diisi!' });
  }

  try {
    await db.execute({
      sql: 'UPDATE inventory SET qty = qty + ? WHERE ingredient = ?',
      args: [parsedQty, ingredient]
    });
    const invMap = await getInventoryMap();
    res.json({ success: true, inventory: invMap });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Gagal melakukan restock', error: err.message });
  }
});

// 5. Global Error Handler Middleware
app.use((err, req, res, next) => {
  console.error('🔥 Server Error Internal:', err);
  res.status(500).json({ 
    success: false, 
    message: 'Terjadi kesalahan internal pada server.', 
    error: err.message 
  });
});

// Export Express App untuk Vercel Serverless Function
module.exports = app;