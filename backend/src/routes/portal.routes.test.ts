import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';

vi.mock('../db/prisma.js', () => ({
  default: {
    customer: { findUnique: vi.fn() },
    invoice: { findMany: vi.fn() },
  },
}));

const createMockResponse = () => ({
  statusCode: 200,
  body: null as any,
  headers: {} as Record<string, string>,
  status(code: number) {
    this.statusCode = code;
    return this;
  },
  json(payload: unknown) {
    this.body = payload;
    return this;
  },
  setHeader(name: string, value: string) {
    this.headers[name] = value;
  },
});

const getHandler = (router: any, method: string, path: string) => {
  const layer = router.stack.find((entry: any) => entry.route?.path === path && entry.route.methods[method]);
  const stack = layer.route.stack;
  return stack[stack.length - 1].handle;
};

let portalRouter: any;
let prisma: any;

beforeAll(async () => {
  portalRouter = (await import('./portal.routes.js')).default;
  prisma = (await import('../db/prisma.js')).default;
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe('customer portal statement', () => {
  it('refuses staff accounts', async () => {
    const res = createMockResponse();
    await getHandler(portalRouter, 'get', '/statement')({ user: { id: 1, role: 'ADMIN', customerId: null }, query: {} }, res, vi.fn());
    expect(res.statusCode).toBe(403);
    expect(prisma.invoice.findMany).not.toHaveBeenCalled();
  });

  it('refuses a customer account not linked to a customer', async () => {
    const res = createMockResponse();
    await getHandler(portalRouter, 'get', '/statement')({ user: { id: 2, role: 'CUSTOMER', customerId: null }, query: {} }, res, vi.fn());
    expect(res.statusCode).toBe(403);
    expect(prisma.invoice.findMany).not.toHaveBeenCalled();
  });

  it('reads only the linked customer, ignores an id in the request, and never selects cost prices', async () => {
    prisma.customer.findUnique.mockResolvedValue({ id: 5, name: 'Клиент', phone: null, companyName: null });
    prisma.invoice.findMany.mockResolvedValue([
      {
        id: 10,
        createdAt: new Date('2026-11-01T10:00:00Z'),
        totalAmount: 1000,
        discount: 0,
        netAmount: 1000,
        paidAmount: 0,
        returnedAmount: 0,
        status: 'partial',
        warehouse: { id: 1, name: 'Склад' },
        items: [],
        // a payment of 400 and a reversed payment of 300: 400 is applied, 600 owed
        payments: [
          { id: 1, amount: 400, method: 'cash', returnId: null, reversalOfId: null, createdAt: new Date() },
          { id: 2, amount: 300, method: 'cash', returnId: null, reversalOfId: null, createdAt: new Date() },
          { id: 3, amount: -300, method: 'cash', returnId: null, reversalOfId: 2, createdAt: new Date() },
        ],
        returns: [],
      },
    ]);

    const res = createMockResponse();
    await getHandler(portalRouter, 'get', '/statement')(
      { user: { id: 3, role: 'CUSTOMER', customerId: 5 }, query: { customerId: '99' }, params: { id: '99' } },
      res,
      vi.fn(),
    );

    expect(res.statusCode).toBe(200);
    expect(prisma.invoice.findMany.mock.calls[0][0].where).toEqual({ customerId: 5, cancelled: false });
    expect(JSON.stringify(prisma.invoice.findMany.mock.calls[0][0].select)).not.toContain('costPrice');
    const [invoice] = res.body.invoices;
    expect(invoice.balancePaidAmount).toBe(400);
    expect(invoice.invoiceBalance).toBe(600);
    expect(res.headers['Cache-Control']).toBe('private, no-store');
  });
});
