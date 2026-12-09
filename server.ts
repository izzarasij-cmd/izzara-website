import 'dotenv/config';
import crypto from 'crypto';
import express from 'express';
import fs from 'fs';
import path from 'path';
import {
  changeAdminPassword,
  claimInitialAdminPassword,
  createAdminToken,
  getAuthStatus,
  requireAdmin,
  verifyAdminPassword,
} from './src/server/auth.ts';
import { dispatchShippedSms, getSmsGatewayStatus } from './src/server/sms.ts';
import { loadStore, resolveSafeUploadFile, saveStore, UPLOADS_DIR } from './src/server/store.ts';
import {
  ALL_SIZES,
  calculateDeliveryFee,
  getEffectivePrice,
  isValidBdPhone,
  normalizeBdPhone,
  ORDER_STATUSES,
  PRODUCT_CATEGORIES,
  type ColorVariant,
  type Order,
  type OrderItem,
  type OrderStatus,
  type Product,
  type ProductCategory,
  type SizeOption,
} from './src/shared/types.ts';

const app = express();
const PORT = Number(process.env.PORT || 3000);

app.use(express.json({ limit: '15mb' }));

// Serve safe uploaded product images
app.get('/uploads/:filename', (req, res) => {
  const safePath = resolveSafeUploadFile(req.params.filename);
  if (!safePath || !fs.existsSync(safePath)) {
    res.status(404).json({ error: 'Image not found' });
    return;
  }
  res.sendFile(safePath);
});

// Public: Get all products
app.get('/api/products', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const store = loadStore();
  res.json({ products: store.products });
});

// Public: Get delivery settings
app.get('/api/settings', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const store = loadStore();
  res.json({ deliverySettings: store.deliverySettings });
});

// Public: Place Cash-on-Delivery order
app.post('/api/orders', (req, res) => {
  const body = req.body as Record<string, unknown>;
  const customerName = typeof body.customerName === 'string' ? body.customerName.trim() : '';
  const rawPhone = typeof body.phone === 'string' ? body.phone.trim() : '';
  const district = typeof body.district === 'string' ? body.district.trim() : '';
  const area = typeof body.area === 'string' ? body.area.trim() : '';
  const address = typeof body.address === 'string' ? body.address.trim() : '';
  const notes = typeof body.notes === 'string' ? body.notes.trim().slice(0, 500) : '';
  const rawItems = Array.isArray(body.items) ? body.items : [];

  if (customerName.length < 2 || customerName.length > 100) {
    res.status(400).json({ error: 'Please enter your full name.' });
    return;
  }
  if (!isValidBdPhone(rawPhone)) {
    res.status(400).json({
      error: 'Please enter a valid Bangladesh mobile number (e.g. 017XXXXXXXX).',
    });
    return;
  }
  if (!district || !area || address.length < 5) {
    res.status(400).json({
      error: 'Please complete your district, area, and full delivery address.',
    });
    return;
  }
  if (rawItems.length === 0) {
    res.status(400).json({ error: 'Your shopping bag is empty.' });
    return;
  }

  const store = loadStore();
  const normalizedPhone = normalizeBdPhone(rawPhone);
  const validatedItems: OrderItem[] = [];
  let subtotal = 0;

  // Validate items & stock before mutating
  const stockDeductions: Array<{ product: Product; size: SizeOption; qty: number }> = [];

  for (const rawItem of rawItems) {
    if (!rawItem || typeof rawItem !== 'object') {
      res.status(400).json({ error: 'Invalid cart item.' });
      return;
    }
    const itemObj = rawItem as Record<string, unknown>;
    const productId = typeof itemObj.productId === 'string' ? itemObj.productId : '';
    const size = itemObj.size as SizeOption;
    const color = typeof itemObj.color === 'string' ? itemObj.color.trim() : '';
    const quantity = Number(itemObj.quantity);

    if (!ALL_SIZES.includes(size) || !Number.isInteger(quantity) || quantity < 1 || quantity > 20) {
      res.status(400).json({ error: 'Invalid size or quantity selected.' });
      return;
    }

    const product = store.products.find((p) => p.id === productId);
    if (!product) {
      res.status(404).json({ error: 'One or more products are no longer available.' });
      return;
    }

    const availableForSize = product.stockBySize?.[size] ?? 0;
    if (availableForSize < quantity) {
      res.status(409).json({
        error: `Only ${availableForSize} unit(s) left in size ${size} for ${product.name}.`,
      });
      return;
    }

    const matchingColor = product.colors.find(
      (c) => c.name.toLowerCase() === color.toLowerCase()
    );
    const chosenColor = matchingColor?.name || product.colors[0]?.name || 'Standard';
    const chosenImage = matchingColor?.imageUrl || product.images[0] || '';
    const unitPrice = getEffectivePrice(product);

    subtotal += unitPrice * quantity;
    validatedItems.push({
      productId: product.id,
      productName: product.name,
      productImage: chosenImage,
      size,
      color: chosenColor,
      quantity,
      unitPrice,
    });
    stockDeductions.push({ product, size, qty: quantity });
  }

  for (const ded of stockDeductions) {
    ded.product.stockBySize[ded.size] = Math.max(0, ded.product.stockBySize[ded.size] - ded.qty);
    ded.product.stock = ALL_SIZES.reduce((sum, sz) => sum + (ded.product.stockBySize[sz] ?? 0), 0);
  }

  const deliveryFee = calculateDeliveryFee(district, subtotal, store.deliverySettings);
  const total = subtotal + deliveryFee;
  const nowIso = new Date().toISOString();
  const codeSuffix = crypto.randomBytes(3).toString('hex').toUpperCase();
  const orderCode = `IZR-${codeSuffix}`;

  const newOrder: Order = {
    id: crypto.randomUUID(),
    orderCode,
    customerName,
    phone: normalizedPhone,
    district,
    area,
    address,
    notes,
    paymentMethod: 'Cash on Delivery',
    status: 'Pending',
    items: validatedItems,
    subtotal,
    deliveryFee,
    total,
    smsSent: false,
    smsStatusMessage: '',
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  store.orders.unshift(newOrder);
  saveStore(store);

  res.status(201).json({ order: newOrder });
});

// Public: Customer self-service order tracking (requires matching orderCode + phone)
app.get('/api/orders/track', (req, res) => {
  const orderCode = typeof req.query.orderCode === 'string' ? req.query.orderCode.trim().toUpperCase() : '';
  const rawPhone = typeof req.query.phone === 'string' ? req.query.phone.trim() : '';
  if (!orderCode || !isValidBdPhone(rawPhone)) {
    res.status(400).json({ error: 'Enter a valid Order ID and Bangladesh mobile number.' });
    return;
  }
  const normalizedPhone = normalizeBdPhone(rawPhone);
  const store = loadStore();
  const order = store.orders.find(
    (o) => o.orderCode.toUpperCase() === orderCode && o.phone === normalizedPhone
  );
  if (!order) {
    res.status(404).json({ error: 'No matching order found for that Order ID and phone number.' });
    return;
  }
  res.json({ order });
});

// Admin Auth Endpoints
app.get('/api/admin/auth/status', (_req, res) => {
  res.json(getAuthStatus());
});

app.post('/api/admin/auth/claim', (req, res) => {
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  const result = claimInitialAdminPassword(password);
  if (!result.ok) {
    res.status(400).json({ error: result.error });
    return;
  }
  const token = createAdminToken();
  res.json({ token });
});

app.post('/api/admin/auth/login', (req, res) => {
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (!password || !verifyAdminPassword(password)) {
    res.status(401).json({ error: 'Incorrect admin passcode.' });
    return;
  }
  const token = createAdminToken();
  res.json({ token });
});

app.get('/api/admin/auth/verify', requireAdmin, (_req, res) => {
  res.json({ authenticated: true });
});

app.post('/api/admin/auth/change-password', requireAdmin, (req, res) => {
  const currentPassword =
    typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
  const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';
  const result = changeAdminPassword(currentPassword, newPassword);
  if (!result.ok) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.json({ ok: true });
});

// Protected Admin Dashboard Overview
app.get('/api/admin/overview', requireAdmin, (_req, res) => {
  const store = loadStore();
  const totalOrders = store.orders.length;
  const pendingOrders = store.orders.filter((o) => o.status === 'Pending').length;
  const totalRevenue = store.orders
    .filter((o) => o.status !== 'Cancelled')
    .reduce((sum, o) => sum + o.total, 0);

  res.json({
    stats: {
      totalOrders,
      totalRevenue,
      totalProducts: store.products.length,
      pendingOrders,
    },
    orders: store.orders,
    deliverySettings: store.deliverySettings,
    smsGateway: getSmsGatewayStatus(),
  });
});

function sanitizeProductPayload(
  raw: Record<string, unknown>,
  existing?: Product
): { error?: string; product?: Product } {
  const name = typeof raw.name === 'string' ? raw.name.trim() : existing?.name || '';
  if (name.length < 3) {
    return { error: 'Product name must be at least 3 characters.' };
  }

  const category = (
    typeof raw.category === 'string' && PRODUCT_CATEGORIES.includes(raw.category as ProductCategory)
      ? raw.category
      : existing?.category || 'Pullover'
  ) as ProductCategory;

  const price = Number(raw.price ?? existing?.price ?? 0);
  if (!Number.isFinite(price) || price <= 0) {
    return { error: 'Product price must be greater than 0.' };
  }

  const rawDiscount = raw.discountPrice;
  let discountPrice: number | null = null;
  if (rawDiscount !== null && rawDiscount !== undefined && rawDiscount !== '') {
    const parsed = Number(rawDiscount);
    if (!Number.isFinite(parsed) || parsed <= 0 || parsed >= price) {
      return { error: 'Discount price must be lower than regular price.' };
    }
    discountPrice = parsed;
  }

  const description =
    typeof raw.description === 'string' ? raw.description.trim() : existing?.description || '';
  const gsm = Math.max(180, Math.min(600, Number(raw.gsm ?? existing?.gsm ?? 350)));
  const fit = typeof raw.fit === 'string' && raw.fit.trim() ? raw.fit.trim() : existing?.fit || 'Relaxed Urban Fit';

  const fabricSpecs = Array.isArray(raw.fabricSpecs)
    ? raw.fabricSpecs.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    : existing?.fabricSpecs || [
        `${gsm} GSM Combed Cotton Brushed Fleece`,
        'Pre-Shrunk Factory Treatment',
        'Jersey-Lined Wrapover Hood',
      ];

  const stockBySize: Record<SizeOption, number> = {
    S: 0,
    M: 0,
    L: 0,
    XL: 0,
    XXL: 0,
  };
  const incomingStock = (raw.stockBySize && typeof raw.stockBySize === 'object'
    ? raw.stockBySize
    : existing?.stockBySize || {}) as Record<string, unknown>;

  for (const sz of ALL_SIZES) {
    const val = Number(incomingStock[sz] ?? 0);
    stockBySize[sz] = Number.isFinite(val) && val >= 0 ? Math.floor(val) : 0;
  }

  const sizes: SizeOption[] = Array.isArray(raw.sizes)
    ? raw.sizes.filter((s): s is SizeOption => ALL_SIZES.includes(s as SizeOption))
    : existing?.sizes || [...ALL_SIZES];

  const totalStock = sizes.reduce((sum, sz) => sum + (stockBySize[sz] ?? 0), 0);

  const images = Array.isArray(raw.images)
    ? raw.images.filter(
        (img): img is string =>
          typeof img === 'string' &&
          (img.startsWith('/src/assets/') || img.startsWith('/uploads/') || img.startsWith('https://'))
      )
    : existing?.images || [];

  if (images.length === 0) {
    return { error: 'Please upload at least one product photo.' };
  }

  const rawColors = Array.isArray(raw.colors)
    ? raw.colors
        .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
        .map((c, idx) => {
          const candidateUrl = typeof c.imageUrl === 'string' ? c.imageUrl.trim() : '';
          return {
            name: typeof c.name === 'string' && c.name.trim() ? c.name.trim() : 'Standard',
            hex: typeof c.hex === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(c.hex) ? c.hex : '#18181B',
            imageUrl:
              idx === 0 || !images.includes(candidateUrl) ? images[0] : candidateUrl,
          };
        })
    : existing?.colors
    ? existing.colors.map((c, idx) => ({
        ...c,
        imageUrl: idx === 0 || !images.includes(c.imageUrl) ? images[0] : c.imageUrl,
      }))
    : [{ name: 'Standard', hex: '#18181B', imageUrl: images[0] }];

  const colors: ColorVariant[] =
    rawColors.length > 0 ? rawColors : [{ name: 'Standard', hex: '#18181B', imageUrl: images[0] }];

  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '');

  const product: Product = {
    id: existing?.id || `izr-${crypto.randomBytes(4).toString('hex')}`,
    slug: slug || `hoodie-${Date.now()}`,
    name,
    category,
    price,
    discountPrice,
    description,
    fabricSpecs,
    gsm,
    fit,
    images,
    colors,
    sizes: sizes.length > 0 ? sizes : [...ALL_SIZES],
    stockBySize,
    stock: totalStock,
    isFeatured: Boolean(raw.isFeatured ?? existing?.isFeatured ?? false),
    isNewArrival: Boolean(raw.isNewArrival ?? existing?.isNewArrival ?? false),
    createdAt: existing?.createdAt || new Date().toISOString(),
  };

  return { product };
}

// Protected Admin: Create Product
app.post('/api/admin/products', requireAdmin, (req, res) => {
  const { error, product } = sanitizeProductPayload(req.body as Record<string, unknown>);
  if (error || !product) {
    res.status(400).json({ error: error || 'Invalid product data.' });
    return;
  }
  const store = loadStore();
  store.products.unshift(product);
  saveStore(store);
  res.status(201).json({ product });
});

// Protected Admin: Update Product
app.put('/api/admin/products/:id', requireAdmin, (req, res) => {
  const store = loadStore();
  const idx = store.products.findIndex((p) => p.id === req.params.id);
  if (idx === -1) {
    res.status(404).json({ error: 'Product not found.' });
    return;
  }
  const { error, product } = sanitizeProductPayload(
    req.body as Record<string, unknown>,
    store.products[idx]
  );
  if (error || !product) {
    res.status(400).json({ error: error || 'Invalid product data.' });
    return;
  }
  store.products[idx] = product;
  saveStore(store);
  res.json({ product });
});

// Protected Admin: Delete Product
app.delete('/api/admin/products/:id', requireAdmin, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const store = loadStore();
  const prevLen = store.products.length;
  store.products = store.products.filter((p) => p.id !== req.params.id);
  if (store.products.length === prevLen) {
    res.status(404).json({ error: 'Product not found.' });
    return;
  }
  if (!store.deletedProductIds.includes(req.params.id)) {
    store.deletedProductIds.push(req.params.id);
  }
  saveStore(store);
  res.json({ ok: true, deletedId: req.params.id });
});

// Protected Admin: Upload Product Image (safe base64 dataUrl)
app.post('/api/admin/upload', requireAdmin, (req, res) => {
  const dataUrl = typeof req.body?.dataUrl === 'string' ? req.body.dataUrl : '';
  const match = dataUrl.match(/^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=]+)$/);
  if (!match) {
    res.status(400).json({ error: 'Please upload a valid JPG, PNG, or WEBP image.' });
    return;
  }
  const ext = match[1] === 'jpeg' ? 'jpg' : match[1];
  const buffer = Buffer.from(match[2], 'base64');
  if (buffer.length > 10 * 1024 * 1024) {
    res.status(400).json({ error: 'Image must be smaller than 10 MB.' });
    return;
  }
  if (!fs.existsSync(UPLOADS_DIR)) {
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
  }
  const filename = `hoodie_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.${ext}`;
  const targetPath = resolveSafeUploadFile(filename);
  if (!targetPath) {
    res.status(400).json({ error: 'Invalid upload filename.' });
    return;
  }
  fs.writeFileSync(targetPath, buffer);
  res.status(201).json({ url: `/uploads/${filename}` });
});

// Protected Admin: Update Delivery Fees
app.put('/api/admin/settings/delivery', requireAdmin, (req, res) => {
  const body = req.body as Record<string, unknown>;
  const dhakaCityFee = Number(body.dhakaCityFee);
  const dhakaSuburbFee = Number(body.dhakaSuburbFee);
  const outsideDhakaFee = Number(body.outsideDhakaFee);
  const freeDeliveryThreshold = Number(body.freeDeliveryThreshold);

  if (
    [dhakaCityFee, dhakaSuburbFee, outsideDhakaFee, freeDeliveryThreshold].some(
      (n) => !Number.isFinite(n) || n < 0
    )
  ) {
    res.status(400).json({ error: 'All delivery fee settings must be non-negative numbers.' });
    return;
  }

  const store = loadStore();
  store.deliverySettings = {
    dhakaCityFee: Math.round(dhakaCityFee),
    dhakaSuburbFee: Math.round(dhakaSuburbFee),
    outsideDhakaFee: Math.round(outsideDhakaFee),
    freeDeliveryThreshold: Math.round(freeDeliveryThreshold),
  };
  saveStore(store);
  res.json({ deliverySettings: store.deliverySettings });
});

// Protected Admin: Update Order Status (+ trigger Shipped Bangla SMS)
app.patch('/api/admin/orders/:id/status', requireAdmin, async (req, res) => {
  const status = req.body?.status as OrderStatus;
  if (!ORDER_STATUSES.includes(status)) {
    res.status(400).json({ error: 'Invalid order status.' });
    return;
  }

  const store = loadStore();
  const order = store.orders.find((o) => o.id === req.params.id);
  if (!order) {
    res.status(404).json({ error: 'Order not found.' });
    return;
  }

  const previousStatus = order.status;
  order.status = status;
  order.updatedAt = new Date().toISOString();

  let smsResult = null;
  if (status === 'Shipped' && previousStatus !== 'Shipped') {
    smsResult = await dispatchShippedSms(order.phone, order.orderCode);
    order.smsSent = smsResult.sent;
    order.smsStatusMessage = smsResult.statusMessage;
  }

  saveStore(store);
  res.json({ order, smsResult });
});

// Protected Admin: Retry Shipped SMS
app.post('/api/admin/orders/:id/retry-sms', requireAdmin, async (req, res) => {
  const store = loadStore();
  const order = store.orders.find((o) => o.id === req.params.id);
  if (!order) {
    res.status(404).json({ error: 'Order not found.' });
    return;
  }
  const smsResult = await dispatchShippedSms(order.phone, order.orderCode);
  order.smsSent = smsResult.sent;
  order.smsStatusMessage = smsResult.statusMessage;
  order.updatedAt = new Date().toISOString();
  saveStore(store);
  res.json({ order, smsResult });
});

async function startServer(): Promise<void> {
  if (process.env.NODE_ENV === 'production') {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(distDir, 'index.html'));
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`IZZARA storefront & API listening on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
