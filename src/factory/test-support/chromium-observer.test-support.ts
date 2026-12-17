import path from "node:path";

import {
  chromium,
  type Browser,
  type BrowserContext,
  type ConsoleMessage,
  type Page,
  type Response,
} from "playwright-core";

import { createIntegrationArtifactDirectory } from "./integration-artifacts.test-support.ts";
import type { OpenClawFactoryFixture } from "./openclaw-bootstrap.test-support.ts";

const MAX_DIAGNOSTICS = 80;
const MAX_TEXT_CHARS = 4_096;

interface BrowserDiagnostic {
  readonly kind: "console" | "pageerror" | "response";
  readonly text: string;
  readonly type?: string;
  readonly status?: number;
  readonly url?: string;
}

export interface ChromiumObserver {
  readonly browser: Browser;
  readonly context: BrowserContext;
  readonly page: Page;
  readonly diagnostics: readonly BrowserDiagnostic[];
  assertNoPageErrors(): void;
  close(input?: { readonly failure?: unknown }): Promise<string | undefined>;
}

export async function startChromiumObserver(options: {
  readonly gateway: OpenClawFactoryFixture;
  readonly artifactName: string;
  readonly factoryPath?: string;
  readonly waitForCard?: boolean;
}): Promise<ChromiumObserver> {
  const browser = await chromium.launch({
    headless: process.env.FACTORY_INTEGRATION_HEADED !== "1",
    ...(process.env.FACTORY_INTEGRATION_DEBUG === "1" ? { slowMo: 100 } : {}),
  });
  const context = await browser.newContext({
    viewport: { width: 1_440, height: 1_000 },
    locale: "en-US",
    reducedMotion: "reduce",
  });
  const diagnostics: BrowserDiagnostic[] = [];
  const page = await context.newPage();
  const retain = (diagnostic: BrowserDiagnostic) => {
    diagnostics.push(diagnostic);
    if (diagnostics.length > MAX_DIAGNOSTICS) diagnostics.shift();
  };
  page.on("console", (message: ConsoleMessage) => {
    if (message.type() === "error" || message.type() === "warning") {
      retain({
        kind: "console",
        type: message.type(),
        text: bounded(message.text()),
      });
    }
  });
  page.on("pageerror", (error) => {
    retain({ kind: "pageerror", text: bounded(error.stack ?? error.message) });
  });
  page.on("response", (response: Response) => {
    if (response.status() >= 400) {
      retain({
        kind: "response",
        status: response.status(),
        url: response.url(),
        text: bounded(response.statusText()),
      });
    }
  });
  try {
    await page.goto(options.gateway.controlUiUrl(), { waitUntil: "domcontentloaded" });
    await page.waitForURL(/\/chat\//);
    await page.getByText("No messages yet", { exact: true }).waitFor();
    if (page.url().includes("token=")) throw new Error("Control UI did not consume the bootstrap token");
    await context.tracing.start({ screenshots: true, snapshots: true, sources: true });
    const factoryUrl = new URL(
      options.factoryPath ?? "/plugin?plugin=factory&id=factory",
      options.gateway.baseUrl,
    );
    await page.goto(factoryUrl.href, { waitUntil: "domcontentloaded" });
    if (options.waitForCard !== false) {
      await page.locator("[data-card-id]").first().waitFor();
    } else {
      await page.locator(".factory").waitFor();
    }
  } catch (error) {
    const observer = createObserver();
    await observer.close({ failure: error });
    throw error;
  }

  return createObserver();

  function createObserver(): ChromiumObserver {
    let closed = false;
    return {
      browser,
      context,
      page,
      diagnostics,
      assertNoPageErrors() {
        const pageErrors = diagnostics.filter((entry) => entry.kind === "pageerror");
        if (pageErrors.length > 0) {
          throw new Error(`Chromium reported page errors: ${JSON.stringify(pageErrors)}`);
        }
      },
      async close(input = {}) {
        if (closed) return undefined;
        closed = true;
        let artifactDir: string | undefined;
        try {
          if (input.failure !== undefined || process.env.FACTORY_INTEGRATION_DEBUG === "1") {
            artifactDir = await retainFailureArtifacts({
              artifactName: options.artifactName,
              context,
              diagnostics,
              failure: input.failure,
              outcome: input.failure === undefined ? "debug" : "failure",
              gateway: options.gateway,
              page,
            });
            console.error(`Chromium integration artifacts: ${artifactDir}`);
          } else {
            await context.tracing.stop();
          }
        } finally {
          await browser.close();
          if (browser.isConnected()) {
            throw new Error("Chromium browser connection remained open after observer cleanup");
          }
        }
        return artifactDir;
      },
    };
  }
}

async function retainFailureArtifacts(input: {
  readonly artifactName: string;
  readonly context: BrowserContext;
  readonly diagnostics: readonly BrowserDiagnostic[];
  readonly failure: unknown;
  readonly outcome: "failure" | "debug";
  readonly gateway: OpenClawFactoryFixture;
  readonly page: Page;
}): Promise<string> {
  const artifactDir = await createIntegrationArtifactDirectory({
    artifactName: input.artifactName,
    failure: input.failure,
    outcome: input.outcome,
    diagnostics: {
      url: input.page.url(),
      browser: input.diagnostics,
      gatewayLog: input.gateway.logs(),
    },
  });
  await input.context.tracing.stop({ path: path.join(artifactDir, "trace.zip") }).catch(() => undefined);
  await input.page.screenshot({
    path: path.join(artifactDir, "screenshot.png"),
    fullPage: true,
  }).catch(() => undefined);
  return artifactDir;
}

function bounded(value: string, limit = MAX_TEXT_CHARS): string {
  if (value.length <= limit) return value;
  return `${value.slice(0, limit)}\n[truncated ${value.length - limit} characters]`;
}
