import express from "express";
import { createServer } from "http";
import { Server } from "socket.io";
import { createServer as createViteServer } from "vite";
import path from "path";
import { fileURLToPath } from "url";
import Database from "better-sqlite3";
import multer from "multer";
import fs from "fs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Gunakan folder /app/data jika di Railway (Volume), jika tidak gunakan folder lokal
const DATA_DIR = process.env.RAILWAY_VOLUME_MOUNT_PATH || __dirname;
const UPLOADS_DIR = path.join(DATA_DIR, "uploads");
const DB_PATH = path.join(DATA_DIR, "motor_business.db");

if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

const db = new Database(DB_PATH);

// Initialize Database
db.exec(`
  CREATE TABLE IF NOT EXISTS motorcycles (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    purchase_price REAL NOT NULL,
    purchase_date TEXT NOT NULL,
    status TEXT DEFAULT 'Available', -- Available, Sold
    photo_url TEXT
  );

  CREATE TABLE IF NOT EXISTS maintenance (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    motorcycle_id INTEGER,
    type TEXT NOT NULL, -- Repair, Sparepart
    cost REAL NOT NULL,
    description TEXT,
    date TEXT NOT NULL,
    photo_url TEXT,
    FOREIGN KEY (motorcycle_id) REFERENCES motorcycles (id)
  );

  CREATE TABLE IF NOT EXISTS sales (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    motorcycle_id INTEGER UNIQUE,
    sale_price REAL NOT NULL,
    sale_date TEXT NOT NULL,
    buyer_name TEXT,
    FOREIGN KEY (motorcycle_id) REFERENCES motorcycles (id)
  );

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT
  );

  INSERT OR IGNORE INTO settings (key, value) VALUES ('initial_capital', '8000000');
`);

async function startServer() {
  const app = express();
  const httpServer = createServer(app);
  const io = new Server(httpServer);
  const PORT = 3000;

  app.use(express.json());
  app.use("/uploads", express.static(UPLOADS_DIR));

  // Multer config for file uploads
  const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOADS_DIR),
    filename: (req, file, cb) => cb(null, Date.now() + "-" + file.originalname),
  });
  const upload = multer({ storage });

  // --- API Routes ---

  // Dashboard Stats
  app.get("/api/stats", (req, res) => {
    const initialCapital = parseFloat(db.prepare("SELECT value FROM settings WHERE key = 'initial_capital'").get().value);
    
    const totalPurchase = db.prepare("SELECT SUM(purchase_price) as total FROM motorcycles").get().total || 0;
    const totalMaintenance = db.prepare("SELECT SUM(cost) as total FROM maintenance").get().total || 0;
    const totalSales = db.prepare("SELECT SUM(sale_price) as total FROM sales").get().total || 0;
    
    const currentInventoryValue = db.prepare("SELECT SUM(purchase_price) as total FROM motorcycles WHERE status = 'Available'").get().total || 0;
    
    // Profit calculation: Total Sales - (Purchase Price of Sold Motors + Maintenance of Sold Motors)
    // Simplified: Total Sales - Total Expenses (for all time)
    // But usually P&L is realized profit.
    const soldMotors = db.prepare(`
      SELECT m.id, m.purchase_price, s.sale_price 
      FROM motorcycles m 
      JOIN sales s ON m.id = s.motorcycle_id
    `).all();
    
    let realizedProfit = 0;
    soldMotors.forEach(motor => {
      const maintenanceCost = db.prepare("SELECT SUM(cost) as total FROM maintenance WHERE motorcycle_id = ?").get(motor.id).total || 0;
      realizedProfit += (motor.sale_price - motor.purchase_price - maintenanceCost);
    });

    res.json({
      initialCapital,
      totalPurchase,
      totalMaintenance,
      totalSales,
      currentInventoryValue,
      realizedProfit,
      balance: initialCapital + totalSales - totalPurchase - totalMaintenance
    });
  });

  // Motorcycles
  app.get("/api/motorcycles", (req, res) => {
    const motors = db.prepare("SELECT * FROM motorcycles ORDER BY purchase_date DESC").all();
    res.json(motors);
  });

  app.post("/api/motorcycles", upload.single("photo"), (req: any, res) => {
    const { name, purchase_price, purchase_date } = req.body;
    const photo_url = req.file ? `/uploads/${req.file.filename}` : null;
    
    const info = db.prepare("INSERT INTO motorcycles (name, purchase_price, purchase_date, photo_url) VALUES (?, ?, ?, ?)")
      .run(name, purchase_price, purchase_date, photo_url);
    
    io.emit("data_updated");
    res.json({ id: info.lastInsertRowid });
  });

  // Maintenance
  app.get("/api/maintenance", (req, res) => {
    const data = db.prepare(`
      SELECT m.*, mt.name as motor_name 
      FROM maintenance m 
      LEFT JOIN motorcycles mt ON m.motorcycle_id = mt.id 
      ORDER BY m.date DESC
    `).all();
    res.json(data);
  });

  app.post("/api/maintenance", upload.single("photo"), (req: any, res) => {
    const { motorcycle_id, type, cost, description, date } = req.body;
    const photo_url = req.file ? `/uploads/${req.file.filename}` : null;
    
    db.prepare("INSERT INTO maintenance (motorcycle_id, type, cost, description, date, photo_url) VALUES (?, ?, ?, ?, ?, ?)")
      .run(motorcycle_id, type, cost, description, date, photo_url);
    
    io.emit("data_updated");
    res.json({ success: true });
  });

  // Sales
  app.get("/api/sales", (req, res) => {
    const data = db.prepare(`
      SELECT s.*, m.name as motor_name, m.purchase_price 
      FROM sales s 
      JOIN motorcycles m ON s.motorcycle_id = m.id 
      ORDER BY s.sale_date DESC
    `).all();
    res.json(data);
  });

  app.post("/api/sales", (req, res) => {
    const { motorcycle_id, sale_price, sale_date, buyer_name } = req.body;
    
    const transaction = db.transaction(() => {
      db.prepare("INSERT INTO sales (motorcycle_id, sale_price, sale_date, buyer_name) VALUES (?, ?, ?, ?)")
        .run(motorcycle_id, sale_price, sale_date, buyer_name);
      db.prepare("UPDATE motorcycles SET status = 'Sold' WHERE id = ?").run(motorcycle_id);
    });
    
    transaction();
    io.emit("data_updated");
    res.json({ success: true });
  });

  // Profit & Loss Report
  app.get("/api/reports/pl", (req, res) => {
    const soldMotors = db.prepare(`
      SELECT m.id, m.name, m.purchase_price, m.purchase_date, s.sale_price, s.sale_date, s.buyer_name
      FROM motorcycles m 
      JOIN sales s ON m.id = s.motorcycle_id
      ORDER BY s.sale_date DESC
    `).all();

    const report = soldMotors.map(motor => {
      const maintenance = db.prepare("SELECT * FROM maintenance WHERE motorcycle_id = ?").all(motor.id);
      const totalMaintenance = maintenance.reduce((sum, item) => sum + item.cost, 0);
      const profit = motor.sale_price - motor.purchase_price - totalMaintenance;
      return { ...motor, maintenance, totalMaintenance, profit };
    });

    res.json(report);
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    // Di Vercel/Production, kita melayani file statis dari folder dist
    const distPath = path.join(__dirname, "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  // Hanya jalankan listen jika tidak di lingkungan Vercel
  if (process.env.NODE_ENV !== "production" || !process.env.VERCEL) {
    httpServer.listen(PORT, "0.0.0.0", () => {
      console.log(`Server running on http://localhost:${PORT}`);
    });
  }
}

startServer();

// Export app untuk Vercel
export default (req: any, res: any) => {
  // Vercel handling logic if needed, but standard express usually works with vercel.json
};
