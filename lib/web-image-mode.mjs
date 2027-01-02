import { createWebImageClient } from "./web-image-client.mjs";
import { createBrowserWebImageClient } from "./web-image-browser.mjs";
import { createWebImageTransportFactory } from "./web-image-transport.mjs";
import { ProviderError } from "./provider-config.mjs";

export function createConfiguredWebImageClient(root, options = {}) {
  const environment = options.environment || process.env;
  const mode = options.webImageMode ?? environment.MAGPIE_GPTFREE_WEB_IMAGE_MODE ?? "http";
  if (!["http", "browser"].includes(mode)) throw new ProviderError("网页绘图模式只能为 http 或 browser。", 400, "invalid_web_image_mode");
  if (mode === "browser") return createBrowserWebImageClient({ launch: options.webBrowserLaunch,
    channel: environment.MAGPIE_GPTFREE_WEB_IMAGE_BROWSER, now: options.now });
  return createWebImageClient({ fetcher: options.fetcher, now: options.now,
    transportFactory: options.webTransportFactory || (!options.fetcher ? createWebImageTransportFactory(root) : undefined),
    rejected: options.rejected });
}
