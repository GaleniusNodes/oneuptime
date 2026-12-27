import OpenStackRollingSend, {
  OpenStackRollingState,
  createOpenStackRollingState,
  startOpenStackRollingCycle,
} from "../../../Utils/OpenStack/OpenStackRollingSend";
import { expect, test } from "@jest/globals";

test("a rolling refresh recognizes existing rows across label types and sends changes immediately", () => {
  const state: OpenStackRollingState = createOpenStackRollingState();
  startOpenStackRollingCycle({
    state,
    now: 1000,
    turns: 20,
    collectionIntervalInMs: 120000,
  });
  const metric: string = "openstack_neutron_subnet";
  const key: string = `${metric}/vm-1`;
  const dueAt: number = 400000;
  // The old single-string hash of "-7.25|vm-1|naïve 🚦|α|false|0|||a|b|".
  state.entries.set(key, { hash: 606358078, dueAt, seenAt: 1000 });
  const send: OpenStackRollingSend = new OpenStackRollingSend({
    state,
    now: 121000,
    keptProjectIds: [],
  });
  const labels: Parameters<OpenStackRollingSend["shouldSend"]>[1] = {
    id: "vm-1",
    name: "naïve 🚦|α",
    enabled: false,
    count: 0,
    optional: null,
    absent: undefined,
    list: "a|b",
    note: "",
  };

  expect(send.shouldSend(metric, labels, -7.25)).toBe(false);
  expect(state.entries.get(key)).toEqual({
    hash: 606358078,
    dueAt,
    seenAt: 121000,
  });
  expect(send.shouldSend(metric, { ...labels, note: "updated" }, -7.25)).toBe(
    true,
  );
  expect(send.shouldSend(metric, { ...labels, note: "updated" }, -7.25)).toBe(
    false,
  );
  expect(send.shouldSend(metric, { ...labels, note: "updated" }, null)).toBe(
    true,
  );
  expect(send.heldBack).toBe(2);
  expect(state.entries.get(key)?.dueAt).toBe(dueAt);
});
