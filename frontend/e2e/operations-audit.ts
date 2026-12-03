/** Phase 7: use the actual forms and actual SQLite; no business-response mocks. */
import { expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import Decimal from "decimal.js";

type Item = { id: string; name: string; quantity: string };
export async function auditOperations(page: Page): Promise<void> {
  expect(process.env.NOA_E2E_DISPOSABLE_DATABASE).toBe("1");
  const suffix = randomUUID().slice(0, 8);
  const base = `آزمایشی گردش کامل ${suffix}`;
  const waitWrite = (path: string, status = 201) =>
    page.waitForResponse(
      (r) =>
        new URL(r.url()).pathname === `/api/v1/${path}` &&
        r.request().method() === "POST" &&
        r.status() === status,
    );
  async function get(path: string) {
    const response = await page.request.get(`/api/v1/${path}`);
    expect(response.ok(), await response.text()).toBe(true);
    return response.json();
  }
  async function createItem(name: string, kind: "FILAMENT" | "PRODUCT"): Promise<Item> {
    await page.getByTestId("new-item-name").fill(name);
    await page.getByTestId("new-item-kind").selectOption(kind);
    await page.getByTestId("new-item-quantity").fill("۰");
    await page.getByTestId("new-item-price").fill(kind === "FILAMENT" ? "۱۰۰" : "۰");
    await page.getByTestId("new-item-min").fill("۰");
    const response = waitWrite("warehouse/items");
    await page.getByTestId("new-item-submit").click();
    const item = await (await response).json();
    await expect(page.getByTestId(`item-${item.id}`)).toContainText(name);
    return item;
  }
  async function receipt(item: Item, quantity: string) {
    await page.getByTestId(`move-${item.id}`).click();
    await page.getByTestId("movement-qty").fill(quantity);
    const response = waitWrite(`warehouse/items/${item.id}/movements`);
    await page.getByTestId("movement-submit").click();
    await response;
    await expect(page.getByTestId("movement-form")).toHaveCount(0);
  }
  await page.goto("/warehouse");
  const filament = await createItem(`${base} — فیلامنت`, "FILAMENT");
  const first = await createItem(`${base} — مدل اول`, "PRODUCT");
  const second = await createItem(`${base} — مدل دوم`, "PRODUCT");
  await receipt(filament, "۲۰");

  await page.getByRole("link", { name: "سفارش‌ها", exact: true }).click();
  await page.getByTestId("orders-tab-form").click();
  await page.getByTestId("order-customer").fill(base);
  // Channel selection is gone: every sale is direct.
  await expect(page.getByTestId("order-channel")).toHaveCount(0);
  await page.getByRole("button", { name: "+ افزودن قلم" }).click();
  // Item 3: no grams/time on an order line; item 7: the product comes from the
  // warehouse, so the line is a select of stocked products, not a free name.
  for (const [i, product, qty, price, cost] of [
    [0, first, "۲", "۱۲۳.۴۵۶۷", "۲۳.۴۵۶۷"],
    [1, second, "۱", "۴۵۶.۱۲۳۴", "۵۶.۱۲۳۴"],
  ] as const) {
    await page.getByTestId(`line-product-${i}`).selectOption(product.id);
    await page.getByTestId(`line-quantity-${i}`).fill(qty);
    await page.getByTestId(`line-price-${i}`).fill(price);
    await page.getByTestId(`line-cost-${i}`).fill(cost);
  }
  const orderResponse = waitWrite("orders");
  await page.getByTestId("order-submit").click();
  const order = await (await orderResponse).json();
  await expect(page.getByTestId(`order-${order.id}`)).toContainText("۷۰۳.۰۳۶۸");

  async function createJob(index: number) {
    await page.getByRole("link", { name: "تولید", exact: true }).click();
    await page.getByTestId("job-order").selectOption(order.id);
    await page.getByTestId("job-order-line").selectOption(order.items[index].id);
    // Item 4: there is no «اتصال انبار» mapping any more — the finished models
    // are matched to (or created as) the warehouse product with the same name.
    // Item 6: each spool of the job is chosen with its own grams per piece.
    await page.getByTestId("job-spool-0-item").selectOption(filament.id);
    await page.getByTestId("job-spool-0-grams").fill(index === 0 ? "۱۲.۵" : "۲۰");
    const response = waitWrite("production/jobs");
    await page.getByTestId("job-submit").click();
    const job = await (await response).json();
    expect(job.order_item_id).toBe(order.items[index].id);
    expect(job.unit_price).toBe(order.items[index].unit_price);
    expect(job.unit_cost).toBe(order.items[index].unit_cost);
    expect(job.channel).toBe("direct");
    await expect(page.getByTestId(`job-${job.id}`)).toBeVisible();
    return job;
  }
  const a = await createJob(0);
  let response = waitWrite(`production/jobs/${a.id}/start`, 200);
  await page.getByTestId(`job-${a.id}-start`).click();
  await response;
  response = waitWrite(`production/jobs/${a.id}/finish`, 409);
  await page.getByTestId(`job-${a.id}-finish`).click();
  await response;
  await expect(page.getByTestId("production-message")).toContainText("فیلامنت کافی نیست");
  // Plain numbers: an exponent such as "2E+1" must never reach the user (item 5).
  await expect(page.getByTestId("production-message")).not.toContainText(/[BE][+-]\d/);
  let items: Item[] = (await get("warehouse/summary")).items;
  expect(new Decimal(items.find((i) => i.id === filament.id)!.quantity).eq(20)).toBe(true);
  expect(new Decimal(items.find((i) => i.id === first.id)!.quantity).eq(0)).toBe(true);
  expect((await get(`production/jobs/${a.id}`)).status).toBe("IN_PROGRESS");

  await page.getByRole("link", { name: "انبار", exact: true }).click();
  await receipt(filament, "۱۸۰");
  await page.getByRole("link", { name: "تولید", exact: true }).click();
  response = waitWrite(`production/jobs/${a.id}/finish`, 200);
  await page.getByTestId(`job-${a.id}-finish`).click();
  await response;
  await expect(page.getByTestId(`job-${a.id}`)).toContainText("تمام‌شده");
  expect((await get(`orders/${order.id}`)).status).toBe("IN_PRODUCTION");
  const b = await createJob(1);
  response = waitWrite(`production/jobs/${b.id}/finish`, 200);
  await page.getByTestId(`job-${b.id}-finish`).click();
  await response;
  expect((await get(`orders/${order.id}`)).status).toBe("READY");
  items = (await get("warehouse/summary")).items;
  expect(new Decimal(items.find((i) => i.id === filament.id)!.quantity).eq(155)).toBe(true);
  expect(new Decimal(items.find((i) => i.id === first.id)!.quantity).eq(2)).toBe(true);
  expect(new Decimal(items.find((i) => i.id === second.id)!.quantity).eq(1)).toBe(true);
  const movements: Array<{ kind: string; quantity: string; reference_id: string }> =
    await get("warehouse/movements");
  for (const [id, grams, count] of [
    [a.id, "25", "2"],
    [b.id, "20", "1"],
  ]) {
    const legs = movements.filter((m) => m.reference_id === id);
    expect(legs).toHaveLength(2);
    expect(new Decimal(legs.find((m) => m.kind === "OUT")!.quantity).eq(grams)).toBe(true);
    expect(new Decimal(legs.find((m) => m.kind === "IN")!.quantity).eq(count)).toBe(true);
  }
  const csrf = (await page.context().cookies()).find((c) => c.name === "noa_csrf")!.value;
  const repeat = await page.request.post(`/api/v1/production/jobs/${b.id}/finish`, {
    headers: { "X-CSRF-Token": decodeURIComponent(csrf) },
  });
  expect(repeat.status()).toBe(409);
  expect((await get("warehouse/movements")).length).toBe(movements.length);

  await page.getByRole("link", { name: "سفارش‌ها", exact: true }).click();
  const row = page.getByTestId(`order-${order.id}`);
  await expect(row).toContainText("آمادهٔ ارسال");
  const href = await row.getByRole("link", { name: "پیش‌فاکتور" }).getAttribute("href");
  expect(href).toBe(`/api/v1/orders/${order.id}/proforma.pdf`);
  const document = await page.request.get(href!);
  expect(document.status()).toBe(200);
  if (document.headers()["content-type"].startsWith("application/pdf"))
    expect((await document.body()).subarray(0, 4).toString()).toBe("%PDF");
  else {
    expect(await document.text()).toContain(base);
    expect(await document.text()).toContain("۷۰۳٫۰۳۶۸");
  }

  // Items 1 and 6: the production row names its order and shows the job's
  // quantity against the ordered quantity (2 of 2 for the first line).
  await page.getByRole("link", { name: "تولید", exact: true }).click();
  const jobRow = page.getByTestId(`job-${a.id}`);
  const faDigits = (value: string | number) =>
    String(value).replace(/[0-9]/g, (digit) => "۰۱۲۳۴۵۶۷۸۹"[Number(digit)]);
  await expect(jobRow).toContainText(`سفارش #${faDigits(order.order_number)}`);
  await expect(jobRow).toContainText("کل تعداد سفارش");
  // a finished order is no longer offered for a new production job
  await page.getByTestId("job-order").selectOption("");
  await expect(page.getByTestId("job-order")).not.toContainText(base);

  // Items 8 and 9: an unconfirmed order keeps its lines editable and deletable.
  await page.getByRole("link", { name: "سفارش‌ها", exact: true }).click();
  await page.getByTestId("orders-tab-form").click();
  await page.getByTestId("order-customer").fill(`${base} — موقت`);
  await page.getByTestId("line-name-0").fill(`${base} — قلم موقت`);
  await page.getByTestId("line-price-0").fill("۱۰۰۰");
  await page.getByTestId("line-quantity-0").fill("۱");
  await page.getByTestId("order-discount-type").selectOption("PERCENT");
  await page.getByTestId("order-discount-value").fill("۱۰");
  await expect(page.getByTestId("order-final-total")).toContainText("۹۰۰");
  const draftResponse = waitWrite("orders");
  await page.getByTestId("order-submit").click();
  const draft = await (await draftResponse).json();
  expect(new Decimal(draft.discount_amount).eq(100)).toBe(true);
  expect(new Decimal(draft.total).eq(900)).toBe(true);
  await page.getByTestId(`order-${draft.id}-edit`).click();
  await expect(page.getByTestId("order-discount-type")).toHaveValue("PERCENT");
  await page.getByTestId("line-quantity-0").fill("۴");
  await page.getByTestId("order-discount-type").selectOption("AMOUNT");
  await page.getByTestId("order-discount-value").fill("۲۵۰");
  await expect(page.getByTestId("order-final-total")).toContainText("۳٬۷۵۰");
  const editResponse = page.waitForResponse(
    (r) =>
      new URL(r.url()).pathname === `/api/v1/orders/${draft.id}` &&
      r.request().method() === "PATCH",
  );
  await page.getByTestId("order-submit").click();
  const edited = await editResponse;
  expect(edited.status()).toBe(200);
  expect(new Decimal((await edited.json()).total).eq(3750)).toBe(true);
  await page.getByTestId(`order-${draft.id}-items-toggle`).click();
  await expect(page.getByTestId(`order-${draft.id}-items`)).toContainText("×۴");

  await page.getByTestId(`order-${draft.id}-delete`).click();
  const deleteResponse = page.waitForResponse(
    (r) =>
      new URL(r.url()).pathname === `/api/v1/orders/${draft.id}` &&
      r.request().method() === "DELETE",
  );
  await page.getByTestId(`order-${draft.id}-delete-confirm`).click();
  expect((await deleteResponse).status()).toBe(204);
  await expect(page.getByTestId(`order-${draft.id}`)).toHaveCount(0);

  // An unsaved multi-line draft survives pricing, and a one-time variable is
  // stored exactly once while unit constants and variables are in the unit price.
  const tokenForPricing = decodeURIComponent(
    (await page.context().cookies()).find((c) => c.name === "noa_csrf")!.value,
  );
  const pricingHeaders = { "X-CSRF-Token": tokenForPricing };
  const variableResponse = await page.request.post("/api/v1/settings/pricing/variables", {
    headers: pricingHeaders,
    data: {
      name: `ارسال ${suffix}`,
      scope: "PER_ORDER",
      basis: "AMOUNT",
      allocation: "ONE_TIME",
      value: "500",
    },
  });
  expect(variableResponse.status(), await variableResponse.text()).toBe(201);
  const variable = await variableResponse.json();
  const constantResponse = await page.request.post("/api/v1/settings/pricing/constants", {
    headers: pricingHeaders,
    data: { name: `ثابت ${suffix}`, method: "PER_UNIT", value: "100" },
  });
  expect(constantResponse.status(), await constantResponse.text()).toBe(201);
  const constant = await constantResponse.json();
  await page.getByTestId("orders-tab-form").click();
  await page.getByTestId("order-customer").fill(`${base} — مشتری انتقال`);
  await page.getByTestId("line-name-0").fill("بتمن سه بعدی");
  await page.getByTestId("line-quantity-0").fill("۲");
  await page.getByTestId("line-add").click();
  await page.getByTestId("line-name-1").fill("قلم دیگر");
  await page.getByTestId("line-price-1").fill("۱۰۰۰");
  await page.getByTestId("orders-tab-list").click();
  await page.getByTestId("orders-tab-form").click();
  await expect(page.getByTestId("line-name-1")).toHaveValue("قلم دیگر");
  for (let attempt = 0; attempt < 2; attempt++) {
    await page.getByTestId("line-pricing-0").click();
    await expect(page).toHaveURL(/\/price-calc/);
    await expect(page.getByTestId("pricing-transfer-submit")).toBeDisabled();
    await page.getByTestId("price-filament").selectOption(filament.id);
    await page.getByTestId("input-weight").fill("۱۰");
    await page.getByTestId("input-hours").fill("۱");
    await expect(page.getByTestId("row-filamentCost")).toContainText("۱٬۰۰۰");
    await expect(page.getByTestId("pricing-transfer-submit")).toBeEnabled();
    await page.getByTestId("pricing-transfer-submit").click();
    await expect(page).toHaveURL(/\/orders$/);
    await expect(page.getByTestId("order-customer")).toHaveValue(`${base} — مشتری انتقال`);
    await expect(page.getByTestId("line-name-0")).toHaveValue("بتمن سه بعدی");
    await expect(page.getByTestId("line-name-1")).toHaveValue("قلم دیگر");
    await expect(page.getByTestId("line-pricing-details-0")).toContainText(`ثابت ${suffix}`);
    await expect(page.getByTestId("line-pricing-details-0")).toContainText(`متغیر ارسال ${suffix}`);
    await expect(
      page.getByTestId("line-charges-0").getByText(`قیمت‌گذاری: ارسال ${suffix}`, { exact: false }),
    ).toHaveCount(1);
  }
  const unitPrice = await page.getByTestId("line-price-0").inputValue();
  const transferResponse = waitWrite("orders");
  await page.getByTestId("order-submit").click();
  const transferred = await (await transferResponse).json();
  expect(new Decimal(transferred.items[0].unit_price).eq(unitPrice)).toBe(true);
  expect(transferred.items[0].charges).toHaveLength(1);
  expect(new Decimal(transferred.items[0].charges[0].amount).eq(500)).toBe(true);
  expect(
    new Decimal(transferred.total).eq(new Decimal(unitPrice).times(2).plus(500).plus(1000)),
  ).toBe(true);
  expect(transferred.items[0].notes).toContain(`ثابت ${suffix}`);
  for (const [path, id] of [
    ["variables", variable.id],
    ["constants", constant.id],
  ]) {
    const removed = await page.request.delete(`/api/v1/settings/pricing/${path}/${id}`, {
      headers: pricingHeaders,
    });
    expect(removed.status(), await removed.text()).toBe(204);
  }

  // Shipment deducts produced models immediately and deletes completed jobs;
  // delivery must not deduct them a second time.
  const csrfToken = decodeURIComponent(
    (await page.context().cookies()).find((c) => c.name === "noa_csrf")!.value,
  );
  for (const status of ["SHIPPED", "DELIVERED"] as const) {
    const current = await get(`orders/${order.id}`);
    const transition = await page.request.patch(`/api/v1/orders/${order.id}`, {
      headers: { "X-CSRF-Token": csrfToken },
      data: { version_id: current.version_id, status },
    });
    expect(transition.status(), await transition.text()).toBe(200);
    const currentStock: Item[] = (await get("warehouse/summary")).items;
    expect(new Decimal(currentStock.find((i) => i.id === first.id)!.quantity).eq(0)).toBe(true);
    expect(new Decimal(currentStock.find((i) => i.id === second.id)!.quantity).eq(0)).toBe(true);
    expect((await page.request.get(`/api/v1/production/jobs/${a.id}`)).status()).toBe(404);
    expect((await page.request.get(`/api/v1/production/jobs/${b.id}`)).status()).toBe(404);
  }
  items = (await get("warehouse/summary")).items;
  expect(new Decimal(items.find((i) => i.id === first.id)!.quantity).eq(0)).toBe(true);
  expect(new Decimal(items.find((i) => i.id === second.id)!.quantity).eq(0)).toBe(true);

  // Cancelling requires explicit confirmation; dismissal leaves the order active.
  await page.getByTestId(`order-${transferred.id}-CANCELLED`).click();
  await expect(page.getByTestId("cancel-order-dialog")).toBeVisible();
  await page.getByTestId("cancel-order-dismiss").click();
  expect((await get(`orders/${transferred.id}`)).status).toBe("NEW");
  await page.getByTestId(`order-${transferred.id}-CANCELLED`).click();
  const cancellation = page.waitForResponse(
    (r) =>
      new URL(r.url()).pathname === `/api/v1/orders/${transferred.id}` &&
      r.request().method() === "PATCH" &&
      r.status() === 200,
  );
  await page.getByTestId("cancel-order-confirm").click();
  await cancellation;
  await expect(page.getByTestId(`order-${transferred.id}`)).toHaveCount(0);

  await page.getByTestId("orders-history-link").click();
  await expect(page.getByTestId(`history-order-${order.id}`)).toContainText("تحویل‌شده");
  await expect(page.getByTestId(`history-order-${order.id}-restore`)).toHaveCount(0);
  const restoreResponse = waitWrite(`orders/${transferred.id}/restore`, 200);
  await page.getByTestId(`history-order-${transferred.id}-restore`).click();
  expect((await (await restoreResponse).json()).status).toBe("NEW");
  await expect(page.getByTestId(`history-order-${transferred.id}`)).toHaveCount(0);
  await page.getByTestId("orders-history-back").click();
  // The delivery above went through the API, so the cached list is reloaded
  // rather than invalidated by a UI mutation.
  await page.reload();
  await expect(page.getByTestId(`order-${order.id}`)).toHaveCount(0);
  await expect(page.getByTestId(`order-${transferred.id}`)).toBeVisible();
}
