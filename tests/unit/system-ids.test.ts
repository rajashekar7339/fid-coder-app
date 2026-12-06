// Tests stable node ids and linkage keys. Line numbers are not part of an id.

import assert from "node:assert/strict";
import test from "node:test";
import { edgeId, methodLinkage, nodeId, typeLinkage } from "../../src/main/system/ids.ts";

test("a node id survives a line move and changes when the file moves", () => {
  const qualified = "com.acme.orders.OrderService#find(long)";
  const file = "src/main/java/com/acme/orders/OrderService.java";
  const id = nodeId("s_checkout", "r_orders", "method", qualified, file);
  assert.equal(id, nodeId("s_checkout", "r_orders", "method", qualified, file));
  assert.notEqual(id, nodeId("s_checkout", "r_orders", "method", qualified, "src/moved/OrderService.java"));
  assert.notEqual(id, nodeId("s_checkout", "r_orders", "method", "com.acme.orders.OrderService#find(String)", file));
  assert.match(id, /^n_[0-9a-f]{16}$/);
});

test("linkage keys keep the Maven coordinate and the parameter list", () => {
  assert.equal(
    typeLinkage("com.acme", "orders-api", "com.acme.orders.OrderService"),
    "java:com.acme:orders-api:com.acme.orders.OrderService",
  );
  assert.equal(
    methodLinkage("com.acme", "orders-api", "com.acme.orders.OrderService", "find", "long"),
    "java:com.acme:orders-api:com.acme.orders.OrderService#find(long)",
  );
  assert.equal(edgeId("n_a", "calls", "n_b"), edgeId("n_a", "calls", "n_b"));
  assert.notEqual(edgeId("n_a", "calls", "n_b"), edgeId("n_a", "http_calls", "n_b"));
});
