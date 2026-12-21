import { describe, expect, it } from "vitest";
import {
  MAX_LOG_SERVICE_TABS,
  activateLogServiceTab,
  closeLogServiceTab,
  makeLogServiceKey,
  openLogServiceTab,
} from "../src/runtime/logServiceTabs.js";

function openMany(names: string[], start = 1) {
  let tabs: ReturnType<typeof openLogServiceTab>["tabs"] = [];
  let activeKey = "";
  let t = start;
  for (const name of names) {
    const r = openLogServiceTab(tabs, "/proj", name, t++);
    tabs = r.tabs;
    activeKey = r.activeKey;
  }
  return { tabs, activeKey, nextTime: t };
}

describe("multi-service log tabs", () => {
  it("switches among opened service tabs without dropping others", () => {
    let { tabs, activeKey, nextTime } = openMany(["api", "web"]);
    expect(tabs.map((t) => t.serviceName)).toEqual(["api", "web"]);
    expect(activeKey).toBe(makeLogServiceKey("/proj", "web"));

    const activated = activateLogServiceTab(tabs, makeLogServiceKey("/proj", "api"), nextTime)!;
    tabs = activated.tabs;
    activeKey = activated.activeKey;
    expect(activeKey).toBe(makeLogServiceKey("/proj", "api"));
    expect(tabs.map((t) => t.serviceName)).toEqual(["api", "web"]);
  });

  it("closing the active tab activates a neighbor; closing the last tab clears the drawer", () => {
    let { tabs, activeKey } = openMany(["a", "b", "c"]);
    expect(activeKey).toBe(makeLogServiceKey("/proj", "c"));

    let closed = closeLogServiceTab(tabs, activeKey, activeKey);
    tabs = closed.tabs;
    activeKey = closed.activeKey!;
    expect(tabs.map((t) => t.serviceName)).toEqual(["a", "b"]);
    expect(activeKey).toBe(makeLogServiceKey("/proj", "b"));

    closed = closeLogServiceTab(tabs, makeLogServiceKey("/proj", "a"), activeKey);
    tabs = closed.tabs;
    expect(tabs.map((t) => t.serviceName)).toEqual(["b"]);
    expect(closed.activeKey).toBe(makeLogServiceKey("/proj", "b"));

    closed = closeLogServiceTab(tabs, makeLogServiceKey("/proj", "b"), closed.activeKey);
    expect(closed.tabs).toEqual([]);
    expect(closed.activeKey).toBeNull();
  });

  it("caps at 5 tabs and evicts the least recently activated", () => {
    let tabs: ReturnType<typeof openLogServiceTab>["tabs"] = [];
    for (let i = 1; i <= 5; i++) {
      tabs = openLogServiceTab(tabs, "/proj", "s" + i, i).tabs;
    }
    expect(tabs).toHaveLength(MAX_LOG_SERVICE_TABS);
    tabs = activateLogServiceTab(tabs, makeLogServiceKey("/proj", "s1"), 10)!.tabs;
    const sixth = openLogServiceTab(tabs, "/proj", "s6", 11);
    expect(sixth.tabs.map((t) => t.serviceName)).toEqual(["s1", "s3", "s4", "s5", "s6"]);
    expect(sixth.evicted?.serviceName).toBe("s2");
    expect(sixth.activeKey).toBe(makeLogServiceKey("/proj", "s6"));
  });
});
