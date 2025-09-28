// daraz-bot.ts
import { chromium, type Page, type Browser } from "playwright";
import Database from "better-sqlite3";

// Initialize SQLite database
const db = new Database("mydb.sqlite");

type Shop = {
  id: number;
  name: string;
  email: string;
  password: string;
  contextState: string | null;
};

async function main() {
  const browser: Browser = await chromium.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  });

  const shopContexts: { page: Page; shop: Shop }[] = [];
  const rows = db.prepare("SELECT * FROM shops LIMIT -1 OFFSET 0").all() as Shop[];

  // Create contexts/pages for each shop
  for (const row of rows) {
    console.log(`Preparing shop: ${row.name} (id=${row.id})`);
    let context;

    if (row.contextState) {
      try {
        const parsed = JSON.parse(row.contextState);
        context = await browser.newContext({ storageState: parsed });
        console.log(`Reused storage state for shop ${row.id}`);
      } catch (e) {
        console.warn(
          `Failed to parse stored state for shop ${row.id}, creating fresh context.`,
          e
        );
        context = await browser.newContext();
      }
    } else {
      context = await browser.newContext();
    }

    const page = await context.newPage();
    page.setDefaultTimeout(30_000);

    shopContexts.push({ page, shop: row });
  }

  // Loop through shops forever
  while (true) {
    for (const ctx of shopContexts) {
      try {
        await loginProcessor(ctx);
      } catch (err) {
        console.error(`[${ctx.shop.name}] loginProcessor failed: ${(err as Error).message}`);
        continue;
      }

      try {
        await campaign(ctx);
      } catch (err) {
        console.error(`[${ctx.shop.name}] campaign failed: ${(err as Error).message}`);
      }

      try {
        await question(ctx);
      } catch (err) {
        console.error(`[${ctx.shop.name}] question failed: ${(err as Error).message}`);
      }

      await new Promise((r) => setTimeout(r, 1_000)); // short delay between shops
    }

    // wait before looping again
    await new Promise((r) => setTimeout(r, 60_000));
  }

  // Close browser on exit (won’t run unless you break loop)
  // await browser.close();
}

/* ========================== HELPERS ========================== */

async function question(contextObj: { page: Page; shop: Shop }) {
  const { page, shop } = contextObj;

  try {
    await page.goto("https://sellercenter.daraz.com.bd/portal/review/qa", {
      waitUntil: "domcontentloaded",
      timeout: 30_000,
    });

    await new Promise((r) => setTimeout(r, 2000));
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));

    const questionElement = page.locator(".checked > .next-tag-body");
    const questionText = (await questionElement.textContent()) || "";
    const match = questionText.match(/\((\d+)\)/);
    const questionCount = match ? parseInt(match[1], 10) : 0;

    console.log(`[${shop.name}] Question count: ${questionCount}`);
  } catch (e) {
    console.warn(`[${shop.name}] Question check failed: ${(e as Error).message}`);
  }
}

async function campaign(contextObj: { page: Page; shop: Shop }) {
  const { page, shop } = contextObj;

  try {
    await page.goto("https://sellercenter.daraz.com.bd/apps/home/new", {
      waitUntil: "domcontentloaded",
      timeout: 30_000,
    });

    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await page.waitForTimeout(1000);

    const campaigns = page.locator(".campaign-events-content > .next-row");
    const count = await campaigns.count();
    console.log(`[${shop.name}] Found ${count} campaigns.`);
  } catch (e) {
    console.warn(`[${shop.name}] Campaign check failed: ${(e as Error).message}`);
  }
}

async function loginProcessor(contextObj: { page: Page; shop: Shop }) {
  const { page, shop } = contextObj;

  if (await isLoggedIn(page)) {
    console.log(`[${shop.name}] Using existing session.`);
    await finalizeLogin(page);
    return;
  }

  console.log(`[${shop.name}] Logging in...`);
  await loginToDarazSeller(contextObj);
  await finalizeLogin(page);
}

async function loginToDarazSeller(contextObj: { page: Page; shop: Shop }) {
  const { page, shop } = contextObj;

  await page.goto("https://sellercenter.daraz.com.bd/apps/seller/login?login=1", {
    waitUntil: "domcontentloaded",
  });

  await page.getByPlaceholder("Mobile Number/ Email").fill(shop.email);
  await page.getByPlaceholder("Password").fill(shop.password);

  await Promise.all([
    page.getByRole("button", { name: "Login" }).click(),
    page.waitForURL(/.*\/home\/new/, { timeout: 30_000 }).catch(() => null),
  ]);

  if (!(await isLoggedIn(page))) {
    throw new Error("Login failed.");
  }

  const state = await page.context().storageState();
  db.prepare("UPDATE shops SET contextState = ? WHERE id = ?").run(
    JSON.stringify(state),
    shop.id
  );

  console.log(`[${shop.name}] Login successful, context state updated.`);
}

async function finalizeLogin(page: Page) {
  const popupCloseButton = page.locator('button[aria-label="Close"]');
  if (await popupCloseButton.isVisible().catch(() => false)) {
    await popupCloseButton.click();
  }
}

async function isLoggedIn(page: Page) {
  try {
    await page.goto("https://sellercenter.daraz.com.bd/apps/home/new", {
      waitUntil: "domcontentloaded",
      timeout: 10_000,
    });
    return page.url().includes("/home/new");
  } catch {
    return false;
  }
}

/* ========================== START ========================== */
main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
