import { notificationArt } from "@t3tools/shared/notificationArt";
import { expect, it } from "vite-plus/test";

interface Shown {
  readonly status: string;
  readonly badge: string;
  readonly icon: string;
}

/** Runs the served sw.js in a real worker, with stand-ins for the registration and windows. */
function pushThroughWorker(payloads: ReadonlyArray<object>): Promise<Shown[]> {
  const source = `
    const listeners = new Map();
    const addEventListener = self.addEventListener.bind(self);
    self.addEventListener = (type, listener) => listeners.set(type, listener);
    let shown;
    self.registration = { showNotification: async (title, options) => (shown = options) };
    self.clients = { matchAll: async () => [] };
    const load = self.importScripts.bind(self);
    self.importScripts = (path) => load(${JSON.stringify(location.origin)} + path);
    load(${JSON.stringify(`${location.origin}/sw.js`)});
    addEventListener("message", async ({ data }) => {
      const results = [];
      for (const payload of data) {
        let work;
        listeners.get("push")({ data: { json: () => payload }, waitUntil: (p) => (work = p) });
        await work;
        results.push({ status: payload.art.status, badge: shown.badge, icon: shown.icon });
      }
      postMessage(results);
    });
  `;
  const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
  const worker = new Worker(url);
  return new Promise<Shown[]>((resolve, reject) => {
    worker.onmessage = (event) => resolve(event.data);
    worker.onerror = (event) => reject(new Error(event.message));
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a Worker takes no origin
    worker.postMessage(payloads);
  }).finally(() => {
    worker.terminate();
    URL.revokeObjectURL(url);
  });
}

async function pixels(dataUrl: string) {
  const image = await createImageBitmap(await (await fetch(dataUrl)).blob());
  const context = new OffscreenCanvas(image.width, image.height).getContext("2d")!;
  context.drawImage(image, 0, 0);
  const { data } = context.getImageData(0, 0, image.width, image.height);
  return {
    size: [image.width, image.height],
    at: (x: number, y: number) => data.slice((y * image.width + x) * 4).slice(0, 4),
    // Android keeps only the alpha of a badge, so any painted color but white is a mistake.
    whiteOnly: data.every(
      (value, index) => index % 4 === 3 || data[index - (index % 4) + 3] === 0 || value >= 250,
    ),
  };
}

it("sw.js draws a badge and an icon for each status", async () => {
  const colors = {
    completed: [34, 197, 94],
    failed: [239, 68, 68],
    approval: [245, 158, 11],
    input: [245, 158, 11],
  } as const;
  const statuses = Object.keys(colors) as Array<keyof typeof colors>;
  const flame = { kind: "lucide", name: "flame", color: "blue" } as const;
  const shown = await pushThroughWorker(
    [flame, null].flatMap((symbol) =>
      statuses.map((status) => ({
        title: "Thread",
        body: "Fix the login form",
        tag: status,
        path: "/",
        art: notificationArt({ status, symbol, projectIcon: null }),
      })),
    ),
  );

  expect(shown).toHaveLength(8);
  for (const { status, badge, icon } of shown) {
    const small = await pixels(badge);
    expect(small.size).toEqual([96, 96]);
    expect(small.whiteOnly).toBe(true);
    // Inside the corner shape, beside the mark cut out of it.
    expect(small.at(53, 76)[3]).toBe(255);
    const large = await pixels(icon);
    expect(large.size).toEqual([192, 192]);
    expect(large.at(124, 164).slice(0, 3).join()).toBe(
      colors[status as keyof typeof colors].join(),
    );
  }
  // Each status has its own shape, except the two that wait on the user.
  const [completed, failed, approval, input] = shown.map((entry) => entry.badge);
  expect(new Set([completed, failed, approval]).size).toBe(3);
  expect(input).toBe(approval);
});
