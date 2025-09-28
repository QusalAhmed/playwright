import { test, expect } from "@playwright/test";
import type { Page } from "@playwright/test";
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

test("daraz_automation", async ({ browser }) => {
    const shopContexts: { page: Page; shop: Shop; contextDir?: string }[] = [];
    const rows = db
        .prepare("SELECT * FROM shops LIMIT 5 OFFSET 0")
        .all() as Shop[];

    try {
        // Create contexts/pages for each shop
        for (const row of rows) {
            console.log(`Preparing shop: ${row.name} (id=${row.id})`);
            let context;
            if (row.contextState) {
                // Try to parse stored state and reuse it
                try {
                    const parsed = JSON.parse(row.contextState);
                    context = await browser.newContext({
                        storageState: parsed,
                    });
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
            // Optional: set default timeouts for page actions
            page.setDefaultTimeout(30_000);
            shopContexts.push({ page, shop: row });
        }

        // Process each shop sequentially (login -> campaign)
        while (true) {
            for (const ctx of shopContexts) {
                try {
                    await loginProcessor(ctx);
                } catch (err) {
                    // Take a screenshot on login failure for debugging
                    try {
                        const screenshotPath = `screenshots/error-login-${ctx.shop.id}.png`;
                        await ctx.page.screenshot({ path: screenshotPath });
                        console.log(`Screenshot taken: ${screenshotPath}`);
                    } catch (e) {
                        console.error(
                            `[${ctx.shop.name}] Failed to take screenshot: ${
                                (e as Error).message
                            }`
                        );
                    }

                    console.error(
                        `[${ctx.shop.name}] loginProcessor failed: ${
                            (err as Error).message
                        }`
                    );
                    // continue to next shop
                    continue;
                }

                try {
                    await campaign(ctx);
                } catch (err) {
                    console.error(
                        `[${ctx.shop.name}] campaign failed: ${
                            (err as Error).message
                        }`
                    );
                }

                try {
                    await question(ctx);
                } catch (err) {
                    console.error(
                        `[${ctx.shop.name}] question failed: ${
                            (err as Error).message
                        }`
                    );
                }
            }
        }
    } finally {
        // Cleanup contexts (close browser contexts)
        await Promise.allSettled(
            shopContexts.map(async ({ page }) => {
                try {
                    await page.context().close();
                } catch (e) {
                    // ignore
                }
            })
        );

        // close DB
        try {
            db.close();
        } catch (e) {
            // ignore
        }
    }
});

async function question(contextObj: { page: Page; shop: Shop }) {
    const { page, shop } = contextObj;

    // Navigate to questions page
    try {
        await page.goto("https://sellercenter.daraz.com.bd/portal/review/qa", {
            waitUntil: "domcontentloaded",
            timeout: 30_000,
        });
    } catch (e) {
        console.warn(
            `[${shop.name}] Failed to reach questions page within 30s: ${
                (e as Error).message
            }`
        );
        return;
    }

    // Get question element
    const questionElement = page.locator(".checked > .next-tag-body");
    try {
        const questionText = (await questionElement.textContent()) || "";
        // Get question count from questionText. Example: "To Reply(12)"
        const questionCountMatch = questionText.match(/\((\d+)\)/);
        const questionCount = questionCountMatch
            ? parseInt(questionCountMatch[1], 10)
            : 0;
        console.log(`[${shop.name}] Question count: ${questionCount}`);
    } catch (e) {
        console.warn(
            `[${shop.name}] Unable to get question text: ${
                (e as Error).message
            }`
        );
    }
}

async function campaign(contextObj: { page: Page; shop: Shop }) {
    const { page, shop } = contextObj;

    try {
        await page.goto("https://sellercenter.daraz.com.bd/apps/home/new", {
            waitUntil: "domcontentloaded",
            timeout: 30_000,
        });
    } catch (e) {
        console.warn(
            `[${shop.name}] Failed to reach campaigns page within 30s: ${
                (e as Error).message
            }`
        );
        return;
    }

    // Try to scroll to bottom (some pages load on scroll)
    try {
        await page.evaluate(() =>
            window.scrollTo(0, document.body.scrollHeight)
        );
    } catch {}

    await page.waitForTimeout(1000);

    const campaigns = page.locator(".campaign-events-content > .next-row");
    let count = 0;
    try {
        count = await campaigns.count();
    } catch (e) {
        console.warn(
            `[${shop.name}] Unable to count campaigns: ${(e as Error).message}`
        );
    }
    console.log(`[${shop.name}] Found ${count} campaigns.`);
}

async function loginProcessor(contextObj: { page: Page; shop: Shop }) {
    const { page, shop } = contextObj;

    if (shop.contextState) {
        // If we already have stored state, check whether it's still valid
        if (await isLoggedIn(page)) {
            console.log(`[${shop.name}] Using existing session.`);
            await finalizeLogin(page);
            return;
        } else {
            console.log(
                `[${shop.name}] Stored state invalid or expired, re-logging.`
            );
        }
    } else {
        console.log(`[${shop.name}] No stored session, logging in.`);
    }

    // perform fresh login
    await loginToDarazSeller(contextObj);

    console.log(`[${shop.name}] Login successful.`);
    await finalizeLogin(page);
}

async function loginToDarazSeller(contextObj: { page: Page; shop: Shop }) {
    const { page, shop } = contextObj;

    // Make sure full URL with protocol is used
    await page.goto(
        "https://sellercenter.daraz.com.bd/apps/seller/login?login=1",
        {
            waitUntil: "domcontentloaded",
        }
    );

    // Title check: use regex to avoid brittle exact-match failures
    try {
        await expect(page).toHaveTitle(/Daraz Seller Center/i);
    } catch {
        throw new Error("Login page not found (title mismatch).");
    }

    // optional lightweight mouse emulation before typing (not heavy for speed)
    await mouseEmulation(page);

    // Fill in credentials using placeholders (match what snapshot shows)
    await page.getByPlaceholder("Mobile Number/ Email").fill(shop.email);
    await page.getByPlaceholder("Password").fill(shop.password);

    // click login and wait for navigation / network idle
    await Promise.all([
        page.getByRole("button", { name: "Login" }).click(),
        page.waitForURL(/.*\/home\/new/, { timeout: 30_000 }).catch(() => null),
    ]);

    // If URL didn't change, still check some dashboard-specific element
    const loggedIn =
        page.url().includes("/home/new") || (await isDashboardPresent(page));

    if (!loggedIn) {
        throw new Error(
            "Login failed, please check your credentials or MFA/captcha."
        );
    }

    // Save logged-in state per shop (unique file) and update DB
    const state = await page.context().storageState();
    // const filename = `daraz-state-${shop.id}.json`;
    // try {
    //     fs.writeFileSync(filename, JSON.stringify(state));
    // } catch (e) {
    //     console.warn(
    //         `[${shop.name}] Failed to write state file: ${(e as Error).message}`
    //     );
    // }

    // Update DB
    try {
        db.prepare("UPDATE shops SET contextState = ? WHERE id = ?").run(
            JSON.stringify(state),
            shop.id
        );
        console.log(`[${shop.name}] Updated context state in DB.`);
    } catch (e) {
        console.warn(
            `[${shop.name}] Failed to update context state in DB: ${
                (e as Error).message
            }`
        );
    }
}

async function finalizeLogin(page: Page) {
    // close popup if present
    const popupCloseButton = page.locator('button[aria-label="Close"]');
    try {
        if (await popupCloseButton.isVisible({ timeout: 3000 })) {
            await popupCloseButton.click();
        }
    } catch {
        // ignore
    }
}

async function isLoggedIn(page: Page) {
    try {
        // Navigate to dashboard; if it requires auth, it will redirect to login
        await page.goto("https://sellercenter.daraz.com.bd/apps/home/new", {
            waitUntil: "domcontentloaded",
            timeout: 15_000,
        });

        // Heuristic: presence of login placeholder => not logged in
        const loginField = page.getByPlaceholder("Mobile Number/ Email");
        if ((await loginField.count()) > 0) return false;

        // Another heuristic: check URL or a dashboard-specific element
        return (
            page.url().includes("/home/new") || (await isDashboardPresent(page))
        );
    } catch {
        return false;
    }
}

async function isDashboardPresent(page: Page) {
    // Example: a selector that normally appears on dashboard (adjust if needed)
    const selector = "text=Get Started, Get Selling"; // replace with a reliable selector on dashboard
    try {
        const loc = page.locator("text=GET STARTED").first();
        return (await loc.count()) > 0;
    } catch {
        return false;
    }
}

async function mouseEmulation(page: Page) {
    // Lightweight jitter before typing (fast & low-cost)
    try {
        const box = await page
            .locator('input[placeholder="Mobile Number/ Email"]')
            .boundingBox();
        if (!box) return;
        const centerX = box.x + box.width / 2;
        const centerY = box.y + box.height / 2;

        // move to field and jitter a few times
        await page.mouse.move(centerX - 10, centerY - 5, { steps: 3 });
        await page.mouse.move(centerX, centerY, { steps: 4 });
        for (let i = 0; i < 4; i++) {
            const rx = Math.random() * 6 - 3;
            const ry = Math.random() * 6 - 3;
            await page.mouse.move(centerX + rx, centerY + ry, { steps: 3 });
            await page.waitForTimeout(Math.random() * 40 + 10);
        }
    } catch {
        // ignore
    }
}