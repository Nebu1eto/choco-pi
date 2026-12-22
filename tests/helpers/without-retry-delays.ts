import type { TestContext } from "node:test";

export async function withoutRetryDelays<Result>(t: TestContext, body: () => Promise<Result>) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let settled = false;
  const markSettled = () => {
    settled = true;
  };
  const result = body();
  result.then(markSettled, markSettled);
  try {
    while (!settled) {
      await new Promise((resolve) => setImmediate(resolve));
      t.mock.timers.tick(250);
    }
  } finally {
    t.mock.timers.reset();
  }
  return result;
}
