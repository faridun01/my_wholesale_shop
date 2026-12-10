import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '@prisma/client';
import express from 'express';
import { once } from 'node:events';
import type { Server } from 'node:http';
import jwt from 'jsonwebtoken';
import { addMoney, financialJsonReplacer, lineTotal } from '../utils/financial.js';

// Prices that real invoices billed one cent too high per unit under binary floats.
describe('unit price arithmetic', () => {
  it.each([[9.3, 1000], [9.8, 600], [4.65, 540], [8.3, 480], [18.17, 100], [8.8, 144], [35.88, 136]])('bills %s x %s exactly', (price, qty) => {
    expect(lineTotal(qty, String(price))).toBe(addMoney(...Array.from({ length: 1 }, () => Math.round(price * 100) * qty / 100)));
    expect(lineTotal(qty, price)).toBe(lineTotal(qty, String(price)));
  });
});

// Never uses DATABASE_URL: runs only against the isolated *_financial_test database
// provisioned by scripts/test-financial-postgres.mjs.
const testUrl = process.env.FINANCIAL_TEST_DATABASE_URL;
const suite = testUrl ? describe : describe.skip;

suite('full financial lifecycle through the real routes', () => {
  let db: PrismaClient;
  let server: Server;
  let baseUrl: string;
  let token: string;
  let warehouseId: number, adminId: number, customerId: number, categoryId: number;
  let sequence = 0;

  const key = () => `lifecycle-${crypto.randomUUID()}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() as any };
  };
  const newProduct = async (sellingPrice: number) => {
    sequence += 1;
    const name = `Lifecycle ${sequence} ${crypto.randomUUID()}`;
    return (await db.product.create({ data: { name, nameKey: name, unit: 'шт', warehouseId, categoryId, costPrice: 0, sellingPrice, stock: 0 } })).id;
  };
  const restock = (productId: number, quantity: number, costPrice: number, extra: Record<string, unknown> = {}) =>
    call('POST', `/products/${productId}/restock`, { warehouseId, quantity, costPrice, purchaseCostPrice: costPrice, idempotency_key: key(), ...extra });
  const sell = (items: unknown[], discount = 0, paidAmount = 0) =>
    call('POST', '/invoices', { customerId, warehouseId, items, discount, paidAmount, idempotencyKey: key() });
  const pay = (invoiceId: number, amount: number) =>
    call('POST', '/payments', { invoice_id: invoiceId, customer_id: customerId, amount, method: 'cash', idempotency_key: key() });
  const giveBack = (invoiceId: number, amount: number) =>
    call('POST', '/payments/give-back', { invoice_id: invoiceId, amount, method: 'cash', idempotency_key: key() });
  const returnItems = (invoiceId: number, items: Array<{ invoiceItemId: number; quantity: number }>, idempotencyKey = key()) =>
    call('POST', `/invoices/${invoiceId}/return`, { items, reason: 'lifecycle', idempotencyKey, idempotency_key: idempotencyKey });
  const invoiceOf = async (id: number) => db.invoice.findUniqueOrThrow({ where: { id }, include: { items: { orderBy: { id: 'asc' } }, payments: true } });
  const stockOf = async (productId: number) => {
    const [product, batches, ledger] = await Promise.all([
      db.product.findUniqueOrThrow({ where: { id: productId } }),
      db.productBatch.aggregate({ where: { productId }, _sum: { remainingQuantity: true } }),
      db.inventoryTransaction.aggregate({ where: { productId }, _sum: { qtyChange: true } }),
    ]);
    return { cache: Number(product.stock), batches: Number(batches._sum.remainingQuantity || 0), ledger: Number(ledger._sum.qtyChange || 0) };
  };
  const expectStock = async (productId: number, expected: number) => {
    expect(await stockOf(productId)).toEqual({ cache: expected, batches: expected, ledger: expected });
  };
  const money = (value: unknown) => Number(value);

  beforeAll(async () => {
    const parsed = new URL(testUrl!);
    if (!parsed.pathname.endsWith('_financial_test')) throw new Error('Refusing a non-isolated financial test database');
    db = new PrismaClient({ datasources: { db: { url: testUrl! } } });
    (globalThis as any).prisma = db;

    const stamp = crypto.randomUUID();
    warehouseId = (await db.warehouse.create({ data: { name: `Lifecycle ${stamp}` } })).id;
    adminId = (await db.user.create({ data: { username: `l-${stamp}`, passwordHash: 'test-only', role: 'ADMIN', warehouseId } })).id;
    customerId = (await db.customer.create({ data: { name: `Lifecycle ${stamp}` } })).id;
    categoryId = (await db.category.create({ data: { name: `Lifecycle ${stamp}` } })).id;
    token = jwt.sign({ id: adminId }, process.env.JWT_SECRET!, { issuer: process.env.JWT_ISSUER || 'my-wholesale-shop', audience: process.env.JWT_AUDIENCE || 'my-wholesale-shop-users' });

    const app = express();
    app.set('json replacer', financialJsonReplacer);
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).user = { id: adminId, role: req.headers['x-test-role'] || 'ADMIN', warehouseId };
      next();
    });
    app.use('/invoices', (await import('../routes/invoices.routes.js')).default);
    app.use('/payments', (await import('../routes/payments.routes.js')).default);
    app.use('/products', (await import('../routes/products.routes.js')).default);
    app.use('/reports', (await import('../routes/reports.routes.js')).default);
    app.use('/customers', (await import('../routes/customers.routes.js')).default);
    app.use('/dashboard', (await import('../routes/dashboard.routes.js')).default);
    app.use('/staff', (await import('../routes/staff.routes.js')).default);
    app.use((error: any, _req: any, res: any, _next: any) => res.status(error.status || 400).json({ error: error.message }));
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    server?.close();
    await db?.$disconnect();
    delete (globalThis as any).prisma;
  });

  it('keeps money, stock and profit exact from receipt to the final give-back', async () => {
    const a = await newProduct(9.3);
    const b = await newProduct(10);
    expect((await restock(a, 100, 7)).status).toBe(200);
    expect((await restock(b, 10, 4)).status).toBe(200);
    expect((await restock(b, 10, 6)).status).toBe(200);
    await expectStock(a, 100);
    await expectStock(b, 20);

    // 10 x 9.30 = 93.00; 15 x (10.00 - 10%) = 135.00; invoice discount 10% of 228.00.
    const sale = await sell([
      { productId: a, quantity: 10, sellingPrice: '9.3', discount: 0 },
      { productId: b, quantity: 15, sellingPrice: '10', discount: 10 },
    ], 10);
    expect(sale.status).toBe(201);
    const id = sale.data.id;
    let invoice = await invoiceOf(id);
    const [lineA, lineB] = invoice.items;
    expect([money(invoice.totalAmount), money(invoice.netAmount), invoice.status]).toEqual([228, 205.2, 'unpaid']);
    expect([money(lineA.totalPrice), money(lineB.totalPrice)]).toEqual([93, 135]);
    expect([money(lineA.eligibleNetAmount), money(lineB.eligibleNetAmount)]).toEqual([83.7, 121.5]);
    await expectStock(a, 90);
    await expectStock(b, 5);

    const profitOf = async () => {
      const rows = (await call('GET', `/reports/profit?warehouse_id=${warehouseId}`)).data as any[];
      return rows.filter((row) => row.invoice_id === id);
    };
    let rows = await profitOf();
    expect(addMoney(...rows.map((r) => r.net_sales))).toBe(205.2);
    expect(addMoney(...rows.map((r) => r.profit))).toBe(65.2); // cost 70 + 10x4 + 5x6

    expect((await pay(id, 100)).status).toBe(201);
    invoice = await invoiceOf(id);
    expect([money(invoice.paidAmount), invoice.status]).toEqual([100, 'partial']);

    // Partial return: goods value leaves the invoice, the payment stays.
    const first = await returnItems(id, [{ invoiceItemId: lineA.id, quantity: 3 }, { invoiceItemId: lineB.id, quantity: 5 }]);
    expect(first.status).toBe(200);
    invoice = await invoiceOf(id);
    expect([money(invoice.netAmount), money(invoice.returnedAmount), money(invoice.paidAmount), invoice.status]).toEqual([139.59, 65.61, 100, 'partial']);
    await expectStock(a, 93);
    await expectStock(b, 10);
    rows = await profitOf();
    expect(addMoney(...rows.map((r) => r.net_sales))).toBe(139.59);
    expect(addMoney(...rows.map((r) => r.profit))).toBe(40.59); // cost 49 + 5x4 + 5x6

    expect((await returnItems(id, [{ invoiceItemId: lineA.id, quantity: 8 }])).status).toBe(400);
    expect((await pay(id, 39.6)).status).toBe(400);
    expect((await pay(id, 39.59)).status).toBe(201);
    invoice = await invoiceOf(id);
    expect([money(invoice.paidAmount), invoice.status]).toEqual([139.59, 'paid']);

    // Full return: nothing left to owe, the whole payment goes back to the buyer.
    const full = await returnItems(id, [{ invoiceItemId: lineA.id, quantity: 7 }, { invoiceItemId: lineB.id, quantity: 10 }]);
    expect(full.status).toBe(200);
    invoice = await invoiceOf(id);
    expect([money(invoice.netAmount), money(invoice.returnedAmount), money(invoice.paidAmount)]).toEqual([0, 205.2, 139.59]);
    await expectStock(a, 100);
    await expectStock(b, 20);
    expect(await profitOf()).toEqual([]);

    const batches = await db.productBatch.findMany({ where: { productId: b }, orderBy: { id: 'asc' } });
    expect(batches.map((batch) => Number(batch.remainingQuantity))).toEqual([10, 10]);
    expect(await db.saleAllocation.count({ where: { invoiceItem: { invoiceId: id } } })).toBe(0);

    expect((await giveBack(id, 139.6)).status).toBe(400);
    expect((await giveBack(id, 139.59)).status).toBe(201);
    invoice = await invoiceOf(id);
    expect(money(invoice.paidAmount)).toBe(0);
    expect(addMoney(...invoice.payments.map((p) => p.amount))).toBe(0);
    expect(invoice.payments).toHaveLength(3);

    const returnsReport = ((await call('GET', `/reports/returns?warehouse_id=${warehouseId}`)).data as any[]).filter((row) => row.invoice_id === id);
    expect(addMoney(...returnsReport.map((r) => r.total_value))).toBe(205.2);
  });

  it('never loses a cent on repeated partial returns of a discounted line', async () => {
    const p = await newProduct(0.05);
    await restock(p, 10, 0.01);
    const sale = await sell([{ productId: p, quantity: 3, sellingPrice: '0.05' }], 10);
    const id = sale.data.id;
    const [line] = (await invoiceOf(id)).items;
    expect(money((await invoiceOf(id)).netAmount)).toBe(0.13);
    for (const expected of [0.09, 0.04, 0]) {
      expect((await returnItems(id, [{ invoiceItemId: line.id, quantity: 1 }])).status).toBe(200);
      expect(money((await invoiceOf(id)).netAmount)).toBe(expected);
    }
    expect(money((await invoiceOf(id)).returnedAmount)).toBe(0.13);
    expect((await returnItems(id, [{ invoiceItemId: line.id, quantity: 1 }])).status).toBe(400);
  });

  it('applies a repeated return once and refuses returning more than was sold', async () => {
    const p = await newProduct(10);
    await restock(p, 10, 1);
    const sale = await sell([{ productId: p, quantity: 5, sellingPrice: '10' }]);
    const id = sale.data.id;
    const [line] = (await invoiceOf(id)).items;
    const repeatKey = key();
    expect((await returnItems(id, [{ invoiceItemId: line.id, quantity: 2 }], repeatKey)).status).toBe(200);
    expect((await returnItems(id, [{ invoiceItemId: line.id, quantity: 2 }], repeatKey)).status).toBe(200);
    expect(money((await invoiceOf(id)).netAmount)).toBe(30);
    await expectStock(p, 7);
    expect((await returnItems(id, [{ invoiceItemId: line.id, quantity: 4 }])).status).toBe(400);
    await expectStock(p, 7);
  });

  it('lets only one of two simultaneous sales take the last units', async () => {
    const p = await newProduct(10);
    await restock(p, 5, 1);
    const results = await Promise.all([1, 2].map(() => sell([{ productId: p, quantity: 5, sellingPrice: '10' }])));
    expect(results.map((r) => r.status).sort()).toEqual([201, 400]);
    await expectStock(p, 0);
  });

  it('rolls a failed sale back completely', async () => {
    const p = await newProduct(10);
    const short = await newProduct(10);
    await restock(p, 5, 1);
    await restock(short, 1, 1);
    const before = await db.invoice.count({ where: { warehouseId } });
    expect((await sell([{ productId: p, quantity: 5, sellingPrice: '10' }, { productId: short, quantity: 2, sellingPrice: '10' }])).status).toBe(400);
    expect(await db.invoice.count({ where: { warehouseId } })).toBe(before);
    await expectStock(p, 5);
    await expectStock(short, 1);
  });

  it('keeps the stock ledger through an invoice edit', async () => {
    const p = await newProduct(10);
    await restock(p, 20, 1);
    const sale = await sell([{ productId: p, quantity: 5, sellingPrice: '10' }]);
    const id = sale.data.id;
    const before = await db.inventoryTransaction.findMany({ where: { referenceId: id, type: 'outgoing' } });
    const edit = await call('PUT', `/invoices/${id}`, { customerId, items: [{ productId: p, quantity: 8, sellingPrice: '10' }], discount: 0 });
    expect(edit.status).toBe(200);
    const stillThere = await db.inventoryTransaction.findMany({ where: { id: { in: before.map((t) => t.id) } } });
    expect(stillThere).toHaveLength(before.length);
    await expectStock(p, 12);
    expect(money((await invoiceOf(id)).netAmount)).toBe(80);
  });

  it('refuses to edit a cancelled invoice, even for an admin', async () => {
    const p = await newProduct(10);
    await restock(p, 20, 1);
    const sale = await sell([{ productId: p, quantity: 5, sellingPrice: '10' }]);
    const id = sale.data.id;
    expect((await call('POST', `/invoices/${id}/cancel`)).status).toBe(200);
    await expectStock(p, 20);
    expect((await call('PUT', `/invoices/${id}`, { customerId, items: [{ productId: p, quantity: 1, sellingPrice: '10' }] })).status).toBe(400);
    expect((await invoiceOf(id)).cancelled).toBe(true);
    await expectStock(p, 20);
  });

  it('never restores more of a write-off than was written off', async () => {
    const p = await newProduct(10);
    await restock(p, 20, 2);
    const writeOff = await call('POST', `/products/${p}/write-off`, { warehouseId, quantity: 10, reason: 'брак', idempotency_key: key() });
    expect(writeOff.status).toBeLessThan(300);
    const transactionId = writeOff.data.transactionId;
    const giveBackGoods = (quantity: number) => call('POST', `/products/history/${transactionId}/return-writeoff`, { quantity, reason: 'ошибка', idempotency_key: key() });
    expect((await giveBackGoods(6)).status).toBeLessThan(300);
    await expectStock(p, 16);
    expect((await giveBackGoods(6)).status).toBe(400);
    await expectStock(p, 16);
    expect((await giveBackGoods(4)).status).toBeLessThan(300);
    await expectStock(p, 20);
    expect((await giveBackGoods(1)).status).toBe(400);
    await expectStock(p, 20);
  });

  it('does not mistake a cancelled invoice with the same number for a write-off restoration', async () => {
    const p = await newProduct(10);
    await restock(p, 20, 2);
    const writeOff = await call('POST', `/products/${p}/write-off`, { warehouseId, quantity: 10, reason: 'брак', idempotency_key: key() });
    const transactionId = writeOff.data.transactionId;
    await db.inventoryTransaction.create({ data: { productId: p, warehouseId, userId: adminId, qtyChange: 4, type: 'adjustment', reason: `Invoice #${transactionId} Cancelled`, referenceId: transactionId } });

    const report = (await call('GET', `/reports/writeoffs?warehouse_id=${warehouseId}`)).data as any[];
    const row = report.find((r) => r.transaction_id === transactionId);
    expect(row).toMatchObject({ quantity: 10, returned_qty: 0, status: 'writeoff' });
    expect(money(row.total_value)).toBe(20);
  });

  it('asks for confirmation before accepting a cost above the selling price', async () => {
    const p = await newProduct(11);
    const refused = await restock(p, 10, 96.2, { sellingPrice: 11 });
    expect(refused.status).toBe(400);
    expect(refused.data.error).toContain('Себестоимость за 1 шт');
    await expectStock(p, 0);
    expect((await restock(p, 10, 96.2, { sellingPrice: 11, confirmCostAboveSelling: true })).status).toBe(200);
    await expectStock(p, 10);
  });

  it('values a legacy return against the stored total when old rules left a small gap', async () => {
    const p = await newProduct(10);
    await restock(p, 10, 1);
    const sale = await sell([{ productId: p, quantity: 10, sellingPrice: '10' }]);
    const id = sale.data.id;
    // Same shape as a pre-ledger invoice: no line snapshot, a total 1.70 under its lines.
    await db.$executeRaw`UPDATE invoices SET calculation_version = NULL, net_amount = 98.30, returned_amount = 359.68 WHERE id = ${id}`;
    await db.$executeRaw`UPDATE invoice_items SET eligible_net_amount = NULL, allocated_order_discount = NULL WHERE invoice_id = ${id}`;
    const [line] = (await invoiceOf(id)).items;
    expect((await returnItems(id, [{ invoiceItemId: line.id, quantity: 10 }])).status).toBe(200);
    expect(money((await invoiceOf(id)).netAmount)).toBe(0);
    await expectStock(p, 10);
  });

  it('keeps every figure in step when a batch cost is corrected', async () => {
    const p = await newProduct(50);
    await restock(p, 20, 30);
    await restock(p, 20, 40);
    const [older, newer] = await db.productBatch.findMany({ where: { productId: p }, orderBy: { id: 'asc' } });

    // 5 sold from the older batch, then 3 written off from it.
    const sale = await sell([{ productId: p, quantity: 5, sellingPrice: '50' }]);
    const writeOff = await call('POST', `/products/${p}/write-off`, { warehouseId, quantity: 3, reason: 'брак', idempotency_key: key() });
    const stockValue = async () => {
      const batches = await db.productBatch.findMany({ where: { productId: p } });
      return addMoney(...batches.map((b) => lineTotal(b.remainingQuantity, b.costPrice)));
    };
    const profit = async () => addMoney(...((await call('GET', `/reports/profit?warehouse_id=${warehouseId}`)).data as any[]).filter((r) => r.invoice_id === sale.data.id).map((r) => r.profit));
    expect(await stockValue()).toBe(1160); // 12 x 30 + 20 x 40
    expect(await profit()).toBe(100);

    const saved = await call('PUT', `/products/batches/${older.id}/cost`, { purchaseCostPrice: 20 });
    expect(saved.data).toMatchObject({ success: true, changed: true });

    expect(await stockValue()).toBe(1040); // 12 x 20 + 20 x 40
    expect(await profit()).toBe(150);
    const [line] = (await invoiceOf(sale.data.id)).items;
    expect(money(line.costPrice)).toBe(20);
    const outgoing = await db.inventoryTransaction.findFirstOrThrow({ where: { referenceId: sale.data.id, type: 'outgoing' } });
    expect(money(outgoing.costAtTime)).toBe(20);

    const report = (await call('GET', `/reports/writeoffs?warehouse_id=${warehouseId}`)).data as any[];
    expect(money(report.find((r) => r.transaction_id === writeOff.data.transactionId).total_value)).toBe(60);

    // Only the newest batch sets the product card, and quantities never move.
    expect(money((await db.product.findUniqueOrThrow({ where: { id: p } })).costPrice)).toBe(40);
    await call('PUT', `/products/batches/${newer.id}/cost`, { purchaseCostPrice: 35 });
    expect(money((await db.product.findUniqueOrThrow({ where: { id: p } })).costPrice)).toBe(35);
    await expectStock(p, 32);

    // A later restoration goes back into the same batch at the corrected cost.
    expect((await call('POST', `/products/history/${writeOff.data.transactionId}/return-writeoff`, { quantity: 3, reason: 'ошибка', idempotency_key: key() })).status).toBeLessThan(300);
    expect(await db.productBatch.count({ where: { productId: p } })).toBe(2);
    await expectStock(p, 35);

    const trail = await db.inventoryTransaction.count({ where: { productId: p, reason: { startsWith: 'Изменение себестоимости партии' } } });
    expect(trail).toBe(2);
    expect((await call('PUT', `/products/batches/${older.id}/cost`, { purchaseCostPrice: 20 })).data.changed).toBe(false);
  });

  it('refuses an invalid batch cost and asks before accepting one above the selling price', async () => {
    const p = await newProduct(11);
    await restock(p, 10, 9);
    const batch = await db.productBatch.findFirstOrThrow({ where: { productId: p } });
    expect((await call('PUT', `/products/batches/${batch.id}/cost`, { purchaseCostPrice: 0 })).status).toBe(400);
    expect((await call('PUT', `/products/batches/${batch.id}/cost`, { purchaseCostPrice: -1 })).status).toBe(400);
    expect((await call('PUT', `/products/batches/${batch.id}/cost`, { purchaseCostPrice: 96.2 })).status).toBe(400);
    expect(money((await db.productBatch.findUniqueOrThrow({ where: { id: batch.id } })).costPrice)).toBe(9);
    expect((await call('PUT', `/products/batches/${batch.id}/cost`, { purchaseCostPrice: 96.2, confirmCostAboveSelling: true })).status).toBe(200);
    expect(money((await db.productBatch.findUniqueOrThrow({ where: { id: batch.id } })).costPrice)).toBe(96.2);

    const seller = await fetch(`${baseUrl}/products/batches/${batch.id}/cost`, { method: 'PUT', headers: { 'Content-Type': 'application/json', 'x-test-role': 'SELLER' }, body: JSON.stringify({ purchaseCostPrice: 5 }) });
    expect(seller.status).toBe(403);
    expect(money((await db.productBatch.findUniqueOrThrow({ where: { id: batch.id } })).costPrice)).toBe(96.2);
  });

  it('allows deleting only an untouched batch and keeps the journal in step', async () => {
    const p = await newProduct(10);
    await restock(p, 10, 1);
    const second = await restock(p, 5, 2);
    const first = (await db.productBatch.findFirstOrThrow({ where: { productId: p }, orderBy: { id: 'asc' } })).id;
    await sell([{ productId: p, quantity: 1, sellingPrice: '10' }]);

    const shown = (await call('GET', `/products/${p}/batches`)).data as any[];
    expect(shown.find((b) => b.id === first).canDelete).toBe(false);
    expect(shown.find((b) => b.id === second.data.id).canDelete).toBe(true);

    expect((await call('DELETE', `/products/batches/${first}`)).status).toBe(400);
    await expectStock(p, 14);
    expect((await call('DELETE', `/products/batches/${second.data.id}`)).status).toBe(200);
    await expectStock(p, 9);
  });

  it('treats a cancelled invoice as annulled: stock comes back, no money figure includes it', async () => {
    const p = await newProduct(10);
    await restock(p, 10, 1);
    const sale = await sell([{ productId: p, quantity: 4, sellingPrice: '10' }]);
    await expectStock(p, 6);
    expect((await call('POST', `/invoices/${sale.data.id}/cancel`)).status).toBe(200);
    await expectStock(p, 10);
    expect(await db.payment.count({ where: { invoiceId: sale.data.id } })).toBe(0);

    // Older data: cancelled while still carrying a payment and a return.
    const buyer = (await db.customer.create({ data: { name: `Annulled ${crypto.randomUUID()}` } })).id;
    const legacy = await db.invoice.create({ data: { customerId: buyer, userId: adminId, warehouseId, totalAmount: 1260, netAmount: 1260, paidAmount: 1260, returnedAmount: 100, status: 'paid', cancelled: true } });
    await db.payment.create({ data: { customerId: buyer, invoiceId: legacy.id, userId: adminId, amount: 1260, method: 'cash' } });
    await db.return.create({ data: { invoiceId: legacy.id, customerId: buyer, userId: adminId, totalValue: 100 } });

    expect((await call('GET', `/customers/${buyer}/payments`)).data).toEqual([]);
    expect((await call('GET', `/customers/${buyer}/returns`)).data).toEqual([]);
    const report = (await call('GET', `/reports/returns?warehouse_id=${warehouseId}`)).data as any[];
    expect(report.filter((row) => row.invoice_id === legacy.id)).toEqual([]);
    expect((await call('POST', '/payments/give-back', { invoice_id: legacy.id, amount: 1, method: 'cash', idempotency_key: key() })).status).toBe(400);
  });

  it('lists every event of an invoice in order, with who did it and what changed', async () => {
    const p = await newProduct(10);
    const q = await newProduct(20);
    await restock(p, 50, 1);
    await restock(q, 50, 2);
    const id = (await sell([{ productId: p, quantity: 10, sellingPrice: '10', discount: 0 }])).data.id;
    expect((await call('PUT', `/invoices/${id}`, { customerId, items: [{ productId: p, quantity: 8, sellingPrice: '10' }, { productId: q, quantity: 1, sellingPrice: '20' }], discount: 10 })).status).toBe(200);
    const firstPayment = (await pay(id, 50)).data;
    expect((await call('DELETE', `/payments/${firstPayment.id}`)).status).toBe(200);
    expect((await pay(id, 90)).status).toBe(201);
    const newCustomer = await db.customer.create({ data: { name: `History ${crypto.randomUUID()}` } });
    expect((await call('PUT', `/invoices/${id}`, { customerId: newCustomer.id })).status).toBe(200);
    const line = (await invoiceOf(id)).items.find((item) => item.productId === p)!;
    expect((await returnItems(id, [{ invoiceItemId: line.id, quantity: 4 }])).status).toBe(200);
    expect((await giveBack(id, 36)).status).toBe(201);

    const { status, data } = await call('GET', `/invoices/${id}/history`);
    expect(status).toBe(200);
    expect(data.earlierEditsNotKept).toBe(false);
    expect(data.events.map((event: any) => event.type)).toEqual(['created', 'edited', 'payment', 'payment_reversed', 'payment', 'edited', 'returned', 'money_returned']);
    expect(data.events.every((event: any) => typeof event.user === 'string' && event.user.length > 0)).toBe(true);
    const [created, edited, reversedPayment, reversal, payment, customerChange, returned, handedBack] = data.events;
    expect(created.amount).toBe('100');
    expect(created.items).toEqual([expect.objectContaining({ quantity: 10, price: '10', discount: '0', total: 100 })]);
    expect(edited.changes.amount).toEqual({ before: 100, after: 90 });
    expect(edited.changes.discount).toEqual({ before: 0, after: 10 });
    expect(edited.changes.items).toEqual([
      expect.objectContaining({ before: expect.objectContaining({ quantity: 10 }), after: expect.objectContaining({ quantity: 8 }) }),
      expect.objectContaining({ before: null, after: expect.objectContaining({ quantity: 1, price: '20' }) }),
    ]);
    expect([reversedPayment.amount, reversedPayment.reversed, reversal.amount]).toEqual(['50', true, '50']);
    expect([payment.amount, payment.reversed]).toEqual(['90', false]);
    expect(customerChange.changes.customer.after).toBe(newCustomer.name);
    expect([customerChange.changes.amount, customerChange.changes.items]).toEqual([null, []]);
    expect(returned.amount).toBe('36');
    expect(returned.reason).toBe('lifecycle');
    expect(returned.items).toEqual([expect.objectContaining({ quantity: 4, total: 36 })]);
    expect(handedBack.amount).toBe('36');
    expect(JSON.stringify(data)).not.toMatch(/cost/i);
  });

  it('shows a cancellation and a system correction, and keeps history private to the seller', async () => {
    const p = await newProduct(10);
    await restock(p, 50, 1);
    const cancelledId = (await sell([{ productId: p, quantity: 6, sellingPrice: '10', discount: 0 }])).data.id;
    expect((await call('POST', `/invoices/${cancelledId}/cancel`)).status).toBe(200);
    const cancelled = (await call('GET', `/invoices/${cancelledId}/history`)).data.events.at(-1);
    expect([cancelled.type, cancelled.quantityRestored, cancelled.exactDate]).toEqual(['cancelled', 6, true]);
    expect(cancelled.user).toEqual(expect.any(String));

    const id = (await sell([{ productId: p, quantity: 10, sellingPrice: '10', discount: 0 }])).data.id;
    await db.invoice.update({ where: { id }, data: { createdAt: new Date('2026-05-01T00:00:00Z') } });
    await db.invoiceRevision.create({ data: { invoiceId: id, userId: adminId, snapshot: {
      correction: 'Исправление завышения цены на 0,01 за единицу', id, totalAmount: '100.10', discount: '0', netAmount: '100.10',
      items: [{ id: 1, productId: p, quantity: 10, sellingPrice: '10', discount: '0', totalPrice: '100.10' }],
    } } });
    const history = (await call('GET', `/invoices/${id}/history`)).data;
    expect(history.earlierEditsNotKept).toBe(true);
    expect(history.events[0].amount).toBe('100.1');
    const corrected = history.events.find((event: any) => event.type === 'corrected');
    expect([corrected.user, corrected.note, corrected.changes.amount]).toEqual([null, 'Исправление завышения цены на 0,01 за единицу', { before: 100.1, after: 100 }]);

    const otherSeller = await db.user.create({ data: { username: `h-${crypto.randomUUID()}`, passwordHash: 'test-only', role: 'CASHIER', warehouseId } });
    await db.invoice.update({ where: { id }, data: { userId: otherSeller.id } });
    const refused = await fetch(`${baseUrl}/invoices/${id}/history`, { headers: { 'x-test-role': 'CASHIER' } });
    expect(refused.status).toBe(403);
    expect((await call('GET', '/invoices/999999999/history')).status).toBe(404);
  });

  it('shows every payment at once in the history, the customer list and the customer portal (the act sources)', async () => {
    const buyerId = (await db.customer.create({ data: { name: `Act ${crypto.randomUUID()}` } })).id;
    const product = await newProduct(25);
    expect((await restock(product, 10, 10)).status).toBe(200);
    const sale = await call('POST', '/invoices', {
      customerId: buyerId, warehouseId, items: [{ productId: product, quantity: 4, sellingPrice: '25', discount: 0 }], discount: 0, paidAmount: 0, idempotencyKey: key(),
    });
    expect(sale.status).toBe(201);
    const invoiceId = sale.data.id;
    const { getPortalLines, getPortalSummary } = await import('./customer-statement.service.js');

    // What every act is built from: the invoice history, the customer list, the portal.
    const sources = async () => {
      const history = (await call('GET', `/customers/${buyerId}/history`)).data as any[];
      const list = (await call('GET', '/customers?limit=1000')).data as any[];
      const portalLines = await getPortalLines(buyerId, { status: 'all' }, { skip: 0, take: 50 });
      const portalSummary = await getPortalSummary(buyerId, { status: 'all' });
      const bulk = (await call('GET', `/customers/statement-lines?ids=${buyerId}&warehouseId=${warehouseId}`)).data;
      const line = history.find((invoice) => invoice.id === invoiceId);
      const listed = list.find((customer) => customer.id === buyerId);
      const bulkLine = bulk[buyerId].find((invoice: any) => invoice.id === invoiceId);
      // The bulk lines (debts page and its act) carry exactly the history's amounts.
      expect([money(bulkLine.invoiceBalance), money(bulkLine.balancePaidAmount), bulkLine.status]).toEqual([
        money(line.invoiceBalance),
        money(line.balancePaidAmount),
        line.status,
      ]);
      return {
        historyBalance: money(line.invoiceBalance),
        historyPaid: money(line.balancePaidAmount),
        status: line.status,
        listBalance: money(listed.balance),
        listPaid: money(listed.total_paid),
        portalBalance: money(portalLines.rows.find((invoice: any) => invoice.id === invoiceId)!.invoiceBalance),
        // Database totals of the portal (debt today) equal the sum of its lines.
        portalDebtToday: money(portalSummary!.overall.balance),
      };
    };

    expect(await sources()).toEqual({ historyBalance: 100, historyPaid: 0, status: 'unpaid', listBalance: 100, listPaid: 0, portalBalance: 100, portalDebtToday: 100 });

    // The bulk route: administrators only, bounded, and scoped to the requested warehouse.
    const asSeller = await fetch(`${baseUrl}/customers/statement-lines?ids=${buyerId}`, { headers: { Authorization: `Bearer ${token}`, 'x-test-role': 'SELLER' } });
    expect(asSeller.status).toBe(403);
    const tooMany = Array.from({ length: 301 }, (_, i) => i + 1).join(',');
    expect((await call('GET', `/customers/statement-lines?ids=${tooMany}`)).status).toBe(400);
    expect((await call('GET', `/customers/statement-lines?ids=${buyerId}&warehouseId=${warehouseId + 100000}`)).data[buyerId]).toBeUndefined();
    expect((await call('GET', '/customers/statement-lines?ids=')).data).toEqual({});

    const payment = await call('POST', '/payments', { invoice_id: invoiceId, customer_id: buyerId, amount: 40, method: 'cash', idempotency_key: key() });
    expect(payment.status).toBe(201);
    expect(await sources()).toEqual({ historyBalance: 60, historyPaid: 40, status: 'partial', listBalance: 60, listPaid: 40, portalBalance: 60, portalDebtToday: 60 });

    expect((await call('DELETE', `/payments/${payment.data.id}`)).status).toBe(200);
    expect(await sources()).toEqual({ historyBalance: 100, historyPaid: 0, status: 'unpaid', listBalance: 100, listPaid: 0, portalBalance: 100, portalDebtToday: 100 });

    expect((await call('POST', '/payments', { invoice_id: invoiceId, customer_id: buyerId, amount: 100, method: 'cash', idempotency_key: key() })).status).toBe(201);
    expect(await sources()).toEqual({ historyBalance: 0, historyPaid: 100, status: 'paid', listBalance: 0, listPaid: 100, portalBalance: 0, portalDebtToday: 0 });

    // Paying past the debt is refused and changes nothing.
    expect((await call('POST', '/payments', { invoice_id: invoiceId, customer_id: buyerId, amount: 1, method: 'cash', idempotency_key: key() })).status).toBe(400);
    expect((await sources()).historyPaid).toBe(100);
  });

  it('filters, pages and totals the customer portal in the database, and shows only the customer\'s own invoices', async () => {
    const { getPortalInvoice, getPortalLines, getPortalSummary } = await import('./customer-statement.service.js');
    const ownerId = (await db.customer.create({ data: { name: `Portal ${crypto.randomUUID()}` } })).id;
    const strangerId = (await db.customer.create({ data: { name: `Portal other ${crypto.randomUUID()}` } })).id;
    const product = await newProduct(10);
    expect((await restock(product, 100, 4)).status).toBe(200);
    const sellTo = async (buyer: number, quantity: number) => {
      const sale = await call('POST', '/invoices', {
        customerId: buyer, warehouseId, items: [{ productId: product, quantity, sellingPrice: '10', discount: 0 }], discount: 0, paidAmount: 0, idempotencyKey: key(),
      });
      expect(sale.status).toBe(201);
      return sale.data.id as number;
    };
    // January 100 unpaid, February 200 paid in full, today 300 with 50 paid.
    const january = await sellTo(ownerId, 10);
    const february = await sellTo(ownerId, 20);
    const today = await sellTo(ownerId, 30);
    const foreign = await sellTo(strangerId, 5);
    await db.invoice.update({ where: { id: january }, data: { createdAt: new Date(2026, 0, 15, 12) } });
    await db.invoice.update({ where: { id: february }, data: { createdAt: new Date(2026, 1, 10, 12) } });
    const payTo = (invoiceId: number, buyer: number, amount: number) =>
      call('POST', '/payments', { invoice_id: invoiceId, customer_id: buyer, amount, method: 'cash', idempotency_key: key() });
    expect((await payTo(february, ownerId, 200)).status).toBe(201);
    expect((await payTo(today, ownerId, 50)).status).toBe(201);

    const all = { status: 'all' as const };
    const page = { skip: 0, take: 50 };
    const ids = async (filter: Parameters<typeof getPortalLines>[1], p = page) => (await getPortalLines(ownerId, filter, p)).rows.map((row: any) => row.id);

    const summary = await getPortalSummary(ownerId, all);
    expect([summary!.overall.count, summary!.overall.amount, summary!.overall.paid, summary!.overall.balance]).toEqual([3, 600, 250, 350]);
    expect(summary!.counts).toEqual({ all: 3, debt: 2, paid: 1 });
    expect(summary!.warehouses.map((w) => w.id)).toEqual([warehouseId]);

    expect(await ids(all)).toEqual([today, february, january]);
    expect(await ids({ status: 'debt' })).toEqual([today, january]);
    expect(await ids({ status: 'paid' })).toEqual([february]);
    expect(await ids({ status: 'all', from: '2026-02-01', to: '2026-02-28' })).toEqual([february]);
    expect((await getPortalSummary(ownerId, { status: 'all', from: '2026-02-01', to: '2026-02-28' }))!.counts).toEqual({ all: 1, debt: 0, paid: 1 });
    expect(await ids({ status: 'all', warehouseId: warehouseId + 100000 })).toEqual([]);

    // Paging: one at a time, newest first, nothing lost or repeated.
    const paged = [0, 1, 2, 3].map((skip) => ids(all, { skip, take: 1 }));
    expect((await Promise.all(paged)).flat()).toEqual([today, february, january]);
    expect((await getPortalLines(ownerId, all, { skip: 0, take: 1 })).total).toBe(3);

    // The database totals are the sum of the lines (the PDF is built from the lines).
    const debtLines = (await getPortalLines(ownerId, { status: 'debt' }, page)).rows as any[];
    const debtTotals = (await getPortalSummary(ownerId, { status: 'debt' }))!.period;
    expect(addMoney(...debtLines.map((row) => row.invoiceBalance))).toBe(debtTotals.balance);
    expect(debtTotals.balance).toBe(350);

    // Another customer's invoice is never shown; one's own comes with goods, without cost prices.
    expect(await getPortalInvoice(ownerId, foreign)).toBeNull();
    expect(await ids(all)).not.toContain(foreign);
    const own = await getPortalInvoice(ownerId, today);
    expect([own!.items.length, money(own!.invoiceBalance), own!.paymentEvents.length]).toEqual([1, 250, 1]);
    expect(JSON.stringify(own)).not.toContain('costPrice');
  });

  it('keeps the dashboard, staff, customers and sales history in agreement through sale, payment, return and cancellation', async () => {
    const buyerId = (await db.customer.create({ data: { name: `Agree ${crypto.randomUUID()}` } })).id;
    const often = await newProduct(10);
    const rare = await newProduct(10);
    expect((await restock(often, 100, 5)).status).toBe(200);
    expect((await restock(rare, 100, 5)).status).toBe(200);
    const sale = async (productId: number, quantity: number) => {
      const response = await call('POST', '/invoices', {
        customerId: buyerId, warehouseId, items: [{ productId, quantity, sellingPrice: '10', discount: 0 }], discount: 0, paidAmount: 0, idempotencyKey: key(),
      });
      expect(response.status).toBe(201);
      return response.data;
    };

    // Every screen against the database, for this warehouse.
    const agree = async () => {
      const [db1] = await db.$queryRaw<any[]>`
        SELECT COUNT(*)::int AS orders, COALESCE(SUM(net_amount), 0)::float AS revenue FROM invoices WHERE cancelled = false AND warehouse_id = ${warehouseId}`;
      const dashboard = (await call('GET', `/dashboard/summary?warehouseId=${warehouseId}`)).data;
      const staff = (await call('GET', `/staff/stats?warehouseId=${warehouseId}`)).data;
      const customers = (await call('GET', `/customers?warehouseId=${warehouseId}&limit=1000`)).data as any[];
      const list = (await call('GET', `/invoices?warehouseId=${warehouseId}&limit=1000`)).data as any[];
      const active = list.filter((invoice) => !invoice.cancelled);
      const listDebt = addMoney(...active.map((invoice) => Math.max(0, money(invoice.netAmount) - Math.min(Math.max(0, money(invoice.balancePaidAmount)), money(invoice.netAmount)))));
      expect(money(dashboard.totalRevenue)).toBe(db1.revenue);
      expect(dashboard.totalOrders).toBe(db1.orders);
      expect(money(staff.totals.soldAmount)).toBe(db1.revenue);
      expect(staff.totals.invoicesCount).toBe(db1.orders);
      expect(money(dashboard.totalDebts)).toBe(addMoney(...customers.map((customer) => customer.balance)));
      expect(money(staff.totals.debtAmount)).toBe(listDebt);
      expect(addMoney(staff.totals.paidAmount, staff.totals.debtAmount)).toBe(money(staff.totals.soldAmount));
      expect(active.length).toBe(db1.orders);
      return { dashboard, customers, buyer: customers.find((customer) => customer.id === buyerId) };
    };

    const before = await agree();
    const first = await sale(often, 3);
    await sale(often, 2);
    await sale(rare, 1);
    let now = await agree();
    expect(money(now.dashboard.totalRevenue)).toBe(addMoney(before.dashboard.totalRevenue, 60));
    expect(money(now.buyer.balance)).toBe(60);

    // The sale screen puts the product sold in more sales first.
    const rank = (await call('GET', `/products/sales-rank?warehouseId=${warehouseId}`)).data as any[];
    const rankOf = (id: number) => rank.find((row) => row.productId === id);
    expect([rankOf(often).invoiceCount, rankOf(often).quantity, rankOf(rare).invoiceCount]).toEqual([2, 5, 1]);
    expect((await fetch(`${baseUrl}/products/sales-rank?warehouseId=${warehouseId}`, { headers: { Authorization: `Bearer ${token}`, 'x-test-role': 'CUSTOMER' } })).status).toBe(403);

    expect((await call('POST', '/payments', { invoice_id: first.id, customer_id: buyerId, amount: 30, method: 'cash', idempotency_key: key() })).status).toBe(201);
    now = await agree();
    expect(money(now.buyer.balance)).toBe(30);

    // Return one of the 3 from the paid invoice: revenue and the top product both drop by one.
    const invoice = await invoiceOf(first.id);
    expect((await returnItems(first.id, [{ invoiceItemId: invoice.items[0].id, quantity: 1 }])).status).toBe(200);
    now = await agree();
    expect(money(now.dashboard.totalRevenue)).toBe(addMoney(before.dashboard.totalRevenue, 50));
    const top = now.dashboard.topProducts.find((product: any) => product.id === often);
    if (top) expect(top.totalSold).toBe(4);

    // Cancel the unpaid one: gone from revenue, orders and debt everywhere.
    const rareInvoice = (await call('GET', `/invoices?warehouseId=${warehouseId}&limit=1000`)).data.find((row: any) => row.items?.some((item: any) => item.productId === rare) && !row.cancelled);
    expect((await call('DELETE', `/invoices/${rareInvoice.id}`)).status).toBe(200);
    now = await agree();
    expect(money(now.dashboard.totalRevenue)).toBe(addMoney(before.dashboard.totalRevenue, 40));
    expect(money(now.buyer.balance)).toBe(20);
  });

  it('refuses a sale without a real customer, on a new sale and on an edit', async () => {
    const product = await newProduct(10);
    expect((await restock(product, 10, 5)).status).toBe(200);
    const serviceCustomerId = (await db.customer.findFirst({ where: { name: { equals: 'Без названия', mode: 'insensitive' } } }))?.id
      ?? (await db.customer.create({ data: { name: 'Без названия' } })).id;
    const items = [{ productId: product, quantity: 1, sellingPrice: '10', discount: 0 }];
    const invoicesBefore = await db.invoice.count();

    for (const customer of [undefined, null, 0, 'abc', serviceCustomerId, 99999999]) {
      const response = await call('POST', '/invoices', { customerId: customer, warehouseId, items, discount: 0, paidAmount: 0, idempotencyKey: key() });
      expect(response.status).toBe(400);
    }
    expect((await call('POST', '/invoices', { warehouseId, items, discount: 0, paidAmount: 0, idempotencyKey: key() })).data.error).toMatch(/Выберите клиента/);
    expect(await db.invoice.count()).toBe(invoicesBefore);

    const sale = await call('POST', '/invoices', { customerId, warehouseId, items, discount: 0, paidAmount: 0, idempotencyKey: key() });
    expect(sale.status).toBe(201);
    for (const customer of [null, serviceCustomerId]) {
      expect((await call('PUT', `/invoices/${sale.data.id}`, { customerId: customer })).status).toBe(400);
    }
    expect((await db.invoice.findUniqueOrThrow({ where: { id: sale.data.id } })).customerId).toBe(customerId);
  });

  it('counts old goods-return offsets as received money in staff totals', async () => {
    const { StaffStatsService } = await import('./staff-stats.service.js');
    const warehouse = (await db.warehouse.create({ data: { name: `Staff ${crypto.randomUUID()}` } })).id;
    const invoice = await db.invoice.create({ data: { customerId, userId: adminId, warehouseId: warehouse, totalAmount: 1000, netAmount: 850, paidAmount: 450, returnedAmount: 150, status: 'partial' } });
    await db.payment.create({ data: { customerId, invoiceId: invoice.id, userId: adminId, amount: 600, method: 'cash' } });
    await db.payment.create({ data: { customerId, invoiceId: invoice.id, userId: adminId, amount: -150, method: 'refund' } });

    const { totals } = await StaffStatsService.getStaffStatsList({ warehouseId: warehouse } as any, db as any);
    expect([totals.soldAmount, totals.paidAmount, totals.debtAmount]).toEqual([850, 600, 250]);
  });
});
