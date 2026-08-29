require('dotenv').config();
const express = require('express');
const http = require('http');
const path = require('path');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const { createClient } = require('@libsql/client');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);

// Inisialisasi Socket.IO dengan Konfigurasi CORS
const io = new Server(server, {
  cors: { 
    origin: "*",
    methods: ["GET", "POST"]
  }
});

// Inisialisasi Client Turso (LibSQL Cloud)
const db = createClient({
  url: process.env.TURSO_DATABASE_URL || 'libsql://posburgerban-dimassyafilacorp-max.turso.io',
  authToken: process.env.TURSO_AUTH_TOKEN
});

// 1. Konfigurasi Session Storage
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
      role TEXT,
      pin TEXT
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
      price INTEGER,
      category TEXT DEFAULT 'Burger'
    );
  `);

  await db.execute(`
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      customerName TEXT,
      orderType TEXT,
      notes TEXT,
      items TEXT,
      total INTEGER,
      status TEXT,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      parent_order_id TEXT,
      table_id TEXT,
      outlet_id TEXT DEFAULT 'OUTLET-1',
      discount_amount INTEGER DEFAULT 0,
      is_open_bill BOOLEAN DEFAULT 0
    );
  `);

  await db.execute(`
    CREATE TABLE IF NOT EXISTS tables (
      id TEXT PRIMARY KEY,
      table_number TEXT UNIQUE,
      capacity INTEGER DEFAULT 4,
      status TEXT DEFAULT 'AVAILABLE'
    );
  `);

  await db.execute(`
    CREATE TABLE IF NOT EXISTS payments (
      id TEXT PRIMARY KEY,
      order_id TEXT,
      payment_method TEXT,
      amount INTEGER,
      reference_number TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await db.execute(`
    CREATE TABLE IF NOT EXISTS customers (
      id TEXT PRIMARY KEY,
      name TEXT,
      phone TEXT UNIQUE,
      email TEXT,
      points INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await db.execute(`
    CREATE TABLE IF NOT EXISTS vouchers (
      code TEXT PRIMARY KEY,
      description TEXT,
      discount_type TEXT,
      discount_value INTEGER,
      min_spend INTEGER DEFAULT 0,
      is_active BOOLEAN DEFAULT 1
    );
  `);

  await db.execute(`
    CREATE TABLE IF NOT EXISTS attendances (
      id TEXT PRIMARY KEY,
      username TEXT,
      clock_in DATETIME DEFAULT CURRENT_TIMESTAMP,
      clock_out DATETIME,
      photo_url TEXT,
      latitude REAL,
      longitude REAL,
      notes TEXT
    );
  `);

  const safeAddColumn = async (table, columnDef) => {
    try {
      await db.execute(`ALTER TABLE ${table} ADD COLUMN ${columnDef};`);
    } catch (e) {}
  };

  await safeAddColumn('menu', 'description TEXT');
  await safeAddColumn('menu', 'category TEXT DEFAULT "Burger"');
  await safeAddColumn('users', 'pin TEXT');
  await safeAddColumn('orders', 'parent_order_id TEXT');
  await safeAddColumn('orders', 'table_id TEXT');
  await safeAddColumn('orders', 'outlet_id TEXT DEFAULT "OUTLET-1"');
  await safeAddColumn('orders', 'discount_amount INTEGER DEFAULT 0');
  await safeAddColumn('orders', 'is_open_bill BOOLEAN DEFAULT 0');

  const adminCheck = await db.execute({
    sql: 'SELECT * FROM users WHERE username = ?',
    args: ['admin']
  });
  if (adminCheck.rows.length === 0) {
    const hashAdmin = await bcrypt.hash('admin123', 10);
    const hashKasir = await bcrypt.hash('kasir123', 10);
    await db.execute({
      sql: 'INSERT INTO users (username, password, role, pin) VALUES (?, ?, ?, ?)',
      args: ['admin', hashAdmin, 'admin', '1234']
    });
    await db.execute({
      sql: 'INSERT INTO users (username, password, role, pin) VALUES (?, ?, ?, ?)',
      args: ['kasir', hashKasir, 'kasir', '5678']
    });
  }

  const invCheck = await db.execute('SELECT COUNT(*) as count FROM inventory');
  if (invCheck.rows[0].count === 0) {
    await db.execute("INSERT INTO inventory VALUES ('bun', 100), ('patty', 100), ('cheese', 100)");
  }

  const menuCheck = await db.execute('SELECT COUNT(*) as count FROM menu');
  if (menuCheck.rows[0].count === 0) {
    await db.execute("INSERT INTO menu (id, name, description, price, category) VALUES ('M1', 'Classic Burger', 'Beef burger klasik dengan saus spesial', 25000, 'Burger'), ('M2', 'Double Cheese Burger', 'Double patty dengan keju lumer', 38000, 'Burger')");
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

// Helper Parse Safely
function safeParseItems(itemsStr) {
  if (typeof itemsStr !== 'string') return itemsStr || [];
  try {
    return JSON.parse(itemsStr);
  } catch (e) {
    return [];
  }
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

// 3. Penanganan Event Socket.IO Real-time
io.on('connection', async (socket) => {
  console.log('⚡ Client terhubung via Socket.IO:', socket.id);

  // Kirim data pesanan aktif saat KDS baru dibuka
  try {
    const rawOrders = await db.execute("SELECT * FROM orders WHERE status NOT IN ('COMPLETED', 'SELESAI') ORDER BY createdAt DESC");
    const activeOrders = rawOrders.rows.map(o => ({
      ...o,
      items: safeParseItems(o.items)
    }));
    socket.emit('initial-orders', activeOrders);
  } catch (err) {
    console.error('Error fetching initial orders for socket:', err);
  }

  // Event Socket untuk update status pesanan langsung dari client
  socket.on('update-status', async ({ orderId, status }) => {
    try {
      await db.execute({
        sql: 'UPDATE orders SET status = ? WHERE id = ?',
        args: [status, orderId]
      });
      io.emit('order-status-updated', { orderId, status });
    } catch (err) {
      console.error('Error socket update-status:', err);
    }
  });

  socket.on('disconnect', () => {
    console.log('🔌 Client terputus:', socket.id);
  });
});

// Route Navigation Fallback
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, '../public', 'login.html'));
});

// RBAC Middleware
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

// 4. API Endpoints Authentication
app.post('/api/login', async (req, res) => {
  const { username, password, pin } = req.body;
  try {
    if (pin) {
      const pinResult = await db.execute({
        sql: 'SELECT * FROM users WHERE pin = ?',
        args: [String(pin)]
      });
      const pinUser = pinResult.rows[0];
      if (!pinUser) return res.status(400).json({ success: false, message: 'PIN salah!' });

      req.session.user = { username: pinUser.username, role: pinUser.role };
      return res.json({ success: true, role: pinUser.role, username: pinUser.username });
    }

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

// 5. API Endpoints Operational
app.get('/api/menu', requireAuth, async (req, res) => {
  try {
    const menus = await db.execute('SELECT * FROM menu');
    res.json(menus.rows);
  } catch (err) {
    res.status(500).json({ success: false, message: 'Gagal mengambil data menu', error: err.message });
  }
});

app.post('/api/menu', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const { id, name, description, price, category } = req.body;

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
      sql: 'INSERT INTO menu (id, name, description, price, category) VALUES (?, ?, ?, ?, ?)',
      args: [menuId, String(name), description ? String(description) : '', parsedPrice, category || 'Burger']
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
    const rawOrders = await db.execute("SELECT * FROM orders WHERE status NOT IN ('COMPLETED', 'SELESAI') ORDER BY createdAt DESC LIMIT 30");
    const parsedOrders = rawOrders.rows.map(o => ({
      ...o,
      items: safeParseItems(o.items)
    }));
    res.json({ inventory: invMap, orders: parsedOrders });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Gagal memuat data awal', error: err.message });
  }
});

app.post('/api/orders', requireAuth, async (req, res) => {
  const { customerName, orderType, notes, items, total, tableId, isOpenBill, discountAmount } = req.body;
  const orderId = 'BB-' + Date.now().toString().slice(-6) + Math.floor(10 + Math.random() * 90);

  try {
    const parsedItems = Array.isArray(items) ? items : safeParseItems(items);

    for (const item of parsedItems) {
      if (item.menuId === 'M1') {
        await db.execute({ sql: 'UPDATE inventory SET qty = qty - ? WHERE ingredient = "bun"', args: [item.quantity || 1] });
        await db.execute({ sql: 'UPDATE inventory SET qty = qty - ? WHERE ingredient = "patty"', args: [item.quantity || 1] });
      } else if (item.menuId === 'M2') {
        await db.execute({ sql: 'UPDATE inventory SET qty = qty - ? WHERE ingredient = "bun"', args: [item.quantity || 1] });
        await db.execute({ sql: 'UPDATE inventory SET qty = qty - ? WHERE ingredient = "patty"', args: [(item.quantity || 1) * 2] });
        await db.execute({ sql: 'UPDATE inventory SET qty = qty - ? WHERE ingredient = "cheese"', args: [(item.quantity || 1) * 2] });
      }
    }

    const orderData = {
      id: orderId,
      customerName: customerName || 'Pelanggan',
      orderType: orderType || 'Dine-In',
      notes: notes || '',
      items: parsedItems,
      total: parseInt(total, 10) || 0,
      status: 'PENDING',
      table_id: tableId || null,
      discount_amount: parseInt(discountAmount, 10) || 0,
      is_open_bill: isOpenBill ? 1 : 0,
      createdAt: new Date().toISOString()
    };

    await db.execute({
      sql: 'INSERT INTO orders (id, customerName, orderType, notes, items, total, status, table_id, discount_amount, is_open_bill) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      args: [orderId, orderData.customerName, orderData.orderType, orderData.notes, JSON.stringify(orderData.items), orderData.total, 'PENDING', orderData.table_id, orderData.discount_amount, orderData.is_open_bill]
    });

    // Broadcast pesanan baru secara real-time via Socket.IO
    io.emit('order-added', orderData);

    res.json({ success: true, data: orderData });
  } catch (err) {
    console.error("Gagal simpan order:", err);
    res.status(500).json({ success: false, message: 'Gagal memproses pesanan', error: err.message });
  }
});

// Endpoint POST khusus KDS untuk update status pesanan
app.post('/api/orders/status', requireAuth, async (req, res) => {
  const { orderId, status } = req.body;
  try {
    await db.execute({
      sql: 'UPDATE orders SET status = ? WHERE id = ?',
      args: [status, orderId]
    });

    // Broadcast update status ke seluruh client
    io.emit('order-status-updated', { orderId, status });

    res.json({ success: true, orderId, status });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Gagal memperbarui status pesanan', error: err.message });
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

    // Broadcast update status ke seluruh client
    io.emit('order-status-updated', { orderId: id, status });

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

    // Informasikan KDS & POS untuk menghapus pesanan yang dibatalkan
    io.emit('order-deleted', id);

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
    
    // Broadcast stok baru ke client
    io.emit('inventory-updated', invMap);

    res.json({ success: true, inventory: invMap });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Gagal melakukan restock', error: err.message });
  }
});

// 6. Global Error Handler Middleware
app.use((err, req, res, next) => {
  console.error('🔥 Server Error Internal:', err);
  res.status(500).json({ 
    success: false, 
    message: 'Terjadi kesalahan internal pada server.', 
    error: err.message 
  });
});

// 7. Jalankan Server HTTP
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`🚀 Server Burgerban berjalan di http://localhost:${PORT}`);
});

module.exports = app;