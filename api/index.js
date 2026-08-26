const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const sqlite3 = require('sqlite3');
const { open } = require('sqlite');
const session = require('express-session');
const bcrypt = require('bcryptjs');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

let db = null;

// 1. Konfigurasi Session Storage yang Aman untuk Serverless Context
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

// Mengarahkan static files ke folder 'public' di luar folder 'api'
app.use(express.static(path.join(__dirname, '../public')));

// 2. Inisialisasi Database SQLite & Middleware Inisialisasi
async function getDB() {
  if (!db) {
    // Di Vercel Serverless, hanya direktori /tmp yang memiliki akses TULIS (write permission)
    const dbPath = process.env.VERCEL 
      ? path.join('/tmp', 'burgerban.db') 
      : path.join(__dirname, 'burgerban.db');

    db = await open({
      filename: dbPath,
      driver: sqlite3.Database
    });

    await db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        username TEXT PRIMARY KEY,
        password TEXT,
        role TEXT
      );
      CREATE TABLE IF NOT EXISTS inventory (
        ingredient TEXT PRIMARY KEY,
        qty INTEGER
      );
      CREATE TABLE IF NOT EXISTS menu (
        id TEXT PRIMARY KEY,
        name TEXT,
        price INTEGER
      );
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

    // Tambahkan kolom createdAt jika belum ada (database lama)
    try {
      await db.exec(`ALTER TABLE orders ADD COLUMN createdAt DATETIME DEFAULT CURRENT_TIMESTAMP;`);
    } catch (e) {
      // Abaikan jika kolom sudah ada
    }

    // Inisialisasi User Default
    const adminExists = await db.get('SELECT * FROM users WHERE username = ?', ['admin']);
    if (!adminExists) {
      const hashAdmin = await bcrypt.hash('admin123', 10);
      const hashKasir = await bcrypt.hash('kasir123', 10);
      await db.run('INSERT INTO users VALUES (?, ?, ?)', ['admin', hashAdmin, 'admin']);
      await db.run('INSERT INTO users VALUES (?, ?, ?)', ['kasir', hashKasir, 'kasir']);
    }

    // Inisialisasi Inventoris
    const invCount = await db.get('SELECT COUNT(*) as count FROM inventory');
    if (invCount.count === 0) {
      await db.run("INSERT INTO inventory VALUES ('bun', 100), ('patty', 100), ('cheese', 100)");
    }

    // Inisialisasi Menu
    const menuCount = await db.get('SELECT COUNT(*) as count FROM menu');
    if (menuCount.count === 0) {
      await db.run("INSERT INTO menu VALUES ('M1', 'Classic Burger', 25000), ('M2', 'Double Cheese Burger', 38000)");
    }
  }
  return db;
}

// Middleware memastikan Database Siap digunakan di Serverless Context
app.use(async (req, res, next) => {
  try {
    await getDB();
    next();
  } catch (err) {
    console.error('❌ Gagal Inisialisasi DB:', err);
    res.status(503).json({ success: false, message: 'Server gagal menghubungkan database.' });
  }
});

// Route Utama (Fallback & Static Navigation)
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, '../public', 'login.html'));
});

// 3. Middleware RBAC (Role-Based Access Control)
function requireAuth(req, res, next) {
  if (req.session && req.session.user) {
    return next();
  }
  return res.status(401).json({ success: false, message: 'Akses ditolak. Silakan login terlebih dahulu!' });
}

function requireRole(role) {
  return (req, res, next) => {
    if (req.session && req.session.user && req.session.user.role === role) {
      return next();
    }
    return res.status(403).json({ success: false, message: 'Hak akses tidak mencukupi!' });
  };
}

// Helper Get Inventory Map
async function getInventoryMap() {
  const invRows = await db.all('SELECT * FROM inventory');
  const invMap = {};
  invRows.forEach(r => invMap[r.ingredient] = r.qty);
  return invMap;
}

// 4. API Endpoints Authentication
app.post('/api/login', async (req, res) => {
  const { username, password } = req.body;
  try {
    const user = await db.get('SELECT * FROM users WHERE username = ?', [username]);
    if (!user) {
      return res.status(400).json({ success: false, message: 'Username tidak ditemukan!' });
    }

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      return res.status(400).json({ success: false, message: 'Password salah!' });
    }

    req.session.user = { username: user.username, role: user.role };
    res.json({ success: true, role: user.role, username: user.username });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Kesalahan Server' });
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
  if (req.session && req.session.user) {
    res.json({ loggedIn: true, user: req.session.user });
  } else {
    res.json({ loggedIn: false });
  }
});

// 5. API Endpoints Operasional
app.get('/api/menu', requireAuth, async (req, res) => {
  try {
    const menus = await db.all('SELECT * FROM menu');
    res.json(menus);
  } catch (err) {
    res.status(500).json({ success: false, message: 'Gagal mengambil data menu' });
  }
});

// REST Endpoint Cadangan untuk Mengambil Data Awal (Cocok untuk Serverless Vercel)
app.get('/api/initial-data', requireAuth, async (req, res) => {
  try {
    const invMap = await getInventoryMap();
    let rawOrders;
    try {
      rawOrders = await db.all('SELECT * FROM orders ORDER BY createdAt DESC LIMIT 15');
    } catch (err) {
      rawOrders = await db.all('SELECT * FROM orders ORDER BY rowid DESC LIMIT 15');
    }
    const parsedOrders = rawOrders.map(o => ({
      ...o,
      items: JSON.parse(o.items)
    }));
    res.json({ inventory: invMap, orders: parsedOrders });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Gagal memuat data awal' });
  }
});

app.post('/api/orders', requireAuth, async (req, res) => {
  const { customerName, orderType, notes, items, total } = req.body;
  const orderId = 'BB-' + Date.now().toString().slice(-6) + Math.floor(10 + Math.random() * 90);

  try {
    await db.run('BEGIN TRANSACTION');

    for (const item of items) {
      if (item.menuId === 'M1') {
        await db.run('UPDATE inventory SET qty = qty - ? WHERE ingredient = "bun"', [item.quantity]);
        await db.run('UPDATE inventory SET qty = qty - ? WHERE ingredient = "patty"', [item.quantity]);
      } else if (item.menuId === 'M2') {
        await db.run('UPDATE inventory SET qty = qty - ? WHERE ingredient = "bun"', [item.quantity]);
        await db.run('UPDATE inventory SET qty = qty - ? WHERE ingredient = "patty"', [item.quantity * 2]);
        await db.run('UPDATE inventory SET qty = qty - ? WHERE ingredient = "cheese"', [item.quantity * 2]);
      }
    }

    const orderData = {
      id: orderId,
      customerName,
      orderType,
      notes: notes || '',
      items,
      total,
      status: 'PENDING'
    };

    await db.run(
      'INSERT INTO orders (id, customerName, orderType, notes, items, total, status) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [orderId, customerName, orderType, notes || '', JSON.stringify(items), total, 'PENDING']
    );

    await db.run('COMMIT');

    const invMap = await getInventoryMap();
    io.emit('new_order', orderData);
    io.emit('inventory_updated', invMap);

    res.json({ success: true, data: orderData });
  } catch (err) {
    await db.run('ROLLBACK');
    console.error("Gagal simpan order:", err);
    res.status(500).json({ success: false, message: 'Gagal memproses pesanan' });
  }
});

app.delete('/api/orders/:id', requireAuth, requireRole('admin'), async (req, res) => {
  const { id } = req.params;
  try {
    const result = await db.run('DELETE FROM orders WHERE id = ?', [id]);
    
    if (result.changes === 0) {
      return res.status(404).json({ success: false, message: 'Pesanan tidak ditemukan' });
    }

    io.emit('order_deleted', { orderId: id });
    res.json({ success: true, message: `Pesanan ${id} berhasil dihapus` });
  } catch (err) {
    console.error(`Gagal menghapus order ${id}:`, err);
    res.status(500).json({ success: false, message: 'Gagal menghapus pesanan dari database' });
  }
});

app.post('/api/restock', requireAuth, requireRole('admin'), async (req, res) => {
  const { ingredient, qty } = req.body;
  try {
    await db.run('UPDATE inventory SET qty = qty + ? WHERE ingredient = ?', [qty, ingredient]);
    const invMap = await getInventoryMap();

    io.emit('inventory_updated', invMap);
    res.json({ success: true, inventory: invMap });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Gagal Restock' });
  }
});

// 6. Socket.io Integration
io.on('connection', async (socket) => {
  try {
    const invMap = await getInventoryMap();
    let rawOrders;
    try {
      rawOrders = await db.all('SELECT * FROM orders ORDER BY createdAt DESC LIMIT 15');
    } catch (err) {
      rawOrders = await db.all('SELECT * FROM orders ORDER BY rowid DESC LIMIT 15');
    }

    const parsedOrders = rawOrders.map(o => ({
      ...o,
      items: JSON.parse(o.items)
    }));

    socket.emit('initial_data', { inventory: invMap, orders: parsedOrders });
  } catch (e) {
    console.error("Error initial socket data:", e);
  }

  socket.on('update_order_status', async ({ orderId, status }) => {
    try {
      await db.run('UPDATE orders SET status = ? WHERE id = ?', [status, orderId]);
      io.emit('order_status_changed', { orderId, status });
    } catch (e) {
      console.error("Gagal update status:", e);
    }
  });

  socket.on('delete_order', async ({ orderId }) => {
    try {
      await db.run('DELETE FROM orders WHERE id = ?', [orderId]);
      io.emit('order_deleted', { orderId });
    } catch (e) {
      console.error(`Gagal menghapus order ${orderId}:`, e);
    }
  });
});

// Running Server (Hanya dijalankan langsung saat lokal)
if (!process.env.VERCEL) {
  const PORT = process.env.PORT || 5001;
  server.listen(PORT, () => {
    console.log(`🚀 Server Burgerban Hub Berjalan di: http://localhost:${PORT}`);
  });
}

// Export Express App untuk Vercel Serverless Function
module.exports = app;