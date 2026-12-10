import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';

vi.mock('../db/prisma.js', () => ({
  default: {
    customer: { findUnique: vi.fn() },
    invoice: { findMany: vi.fn(), findFirst: vi.fn() },
    warehouse: { findMany: vi.fn() },
    $queryRaw: vi.fn(),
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

const customerUser = { id: 3, role: 'CUSTOMER', customerId: 5 };

let portalRouter: any;
let prisma: any;

beforeAll(async () => {
  portalRouter = (await import('./portal.routes.js')).default;
  prisma = (await import('../db/prisma.js')).default;
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe('customer portal access', () => {
  it.each(['/statement/summary', '/statement/lines'])('%s refuses staff and unlinked customer accounts', async (path) => {
    for (const user of [{ id: 1, role: 'ADMIN', customerId: null }, { id: 2, role: 'CUSTOMER', customerId: null }]) {
      const res = createMockResponse();
      await getHandler(portalRouter, 'get', path)({ user, query: {} }, res, vi.fn());
      expect(res.statusCode).toBe(403);
    }
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
    expect(prisma.customer.findUnique).not.toHaveBeenCalled();
  });

  it.each([
    { status: 'everything' },
    { from: '2026-12-10', to: '2026-12-01' },
    { from: '10.12.2026' },
    { warehouseId: 'abc' },
  ])('rejects a bad filter %o before touching the database', async (query) => {
    const res = createMockResponse();
    await getHandler(portalRouter, 'get', '/statement/lines')({ user: customerUser, query }, res, vi.fn());
    expect(res.statusCode).toBe(400);
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it('looks an invoice up only among the linked customer\'s, and calls another\'s "not found"', async () => {
    prisma.invoice.findFirst.mockResolvedValue(null);
    const res = createMockResponse();
    await getHandler(portalRouter, 'get', '/invoices/:id')(
      { user: customerUser, params: { id: '77' }, query: { customerId: '99' } },
      res,
      vi.fn(),
    );
    expect(res.statusCode).toBe(404);
    expect(prisma.invoice.findFirst.mock.calls[0][0].where).toEqual({ id: 77, customerId: 5, cancelled: false });
  });

  it('never selects cost prices or staff accounts for an invoice', async () => {
    prisma.invoice.findFirst.mockResolvedValue(null);
    await getHandler(portalRouter, 'get', '/invoices/:id')({ user: customerUser, params: { id: '1' }, query: {} }, createMockResponse(), vi.fn());
    const select = JSON.stringify(prisma.invoice.findFirst.mock.calls[0][0].select);
    expect(select).not.toContain('costPrice');
    expect(select).not.toContain('user');
  });
});
