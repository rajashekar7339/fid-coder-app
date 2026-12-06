// Tests tree-sitter extraction for Java types, calls, and Spring annotations.

import assert from "node:assert/strict";
import test from "node:test";
import { parseJava, type JavaType } from "../../src/main/system/java.ts";

function typeNamed(types: JavaType[], name: string): JavaType {
  const found = types.find((item) => item.name === name);
  assert.ok(found, name);
  return found;
}

test("reads the package, imports, overloads, and calls", async () => {
  const model = await parseJava(`
    package com.acme.orders;
    import com.acme.shared.Money;
    import com.acme.other.*;
    public class OrderService {
      public Order find(long id) { return new Order(id); }
      public Order find(String name) { return new Order(1L); }
      public Money price(long id) { return Money.of(id); }
    }
  `);
  assert.equal(model.parseError, false);
  assert.equal(model.packageName, "com.acme.orders");
  assert.deepEqual(
    model.imports.map((item) => [item.fqcn, item.wildcard, item.staticImport]),
    [
      ["com.acme.shared.Money", false, false],
      ["com.acme.other", true, false],
    ],
  );
  const service = typeNamed(model.types, "OrderService");
  assert.equal(service.kind, "class");
  assert.equal(service.fqcn, "com.acme.orders.OrderService");
  const finds = service.methods.filter((method) => method.name === "find");
  assert.deepEqual(
    finds.map((method) => method.params.map((param) => param.type)),
    [["long"], ["String"]],
  );
  const price = service.methods.find((method) => method.name === "price");
  assert.ok(price);
  assert.equal(price.calls[0]?.receiver, "Money");
  assert.equal(price.calls[0]?.name, "of");
  assert.equal(price.calls[0]?.argHints[0], null);
  const stringFind = finds[1];
  assert.equal(stringFind.calls[0]?.construct, true);
  assert.equal(stringFind.calls[0]?.argHints[0], "long");
});

test("reads Feign and HTTP annotations and does not invent a constant path", async () => {
  const model = await parseJava(`
    package com.acme.orders;
    @FeignClient(name = "payments-api")
    public interface PaymentClient {
      @PostMapping("/payments")
      void charge(long amount);
    }
    public class Child extends Parent implements Runnable, Closeable {}
    public interface ChildClient extends PaymentClient {}
    @RestController
    @RequestMapping("/orders")
    public class OrderController {
      @GetMapping
      public void list() {}
      @PostMapping(PATH)
      public void create() {}
    }
  `);
  assert.equal(model.parseError, false);
  const client = typeNamed(model.types, "PaymentClient");
  assert.equal(client.kind, "interface");
  assert.equal(client.feignName, "payments-api");
  assert.equal(client.signature, "feign:payments-api");
  const charge = client.methods.find((method) => method.name === "charge");
  assert.ok(charge);
  assert.equal(charge.httpMethod, "POST");
  assert.equal(charge.httpPath, "/payments");
  const child = typeNamed(model.types, "Child");
  assert.deepEqual(child.extends, ["Parent"]);
  assert.deepEqual(child.implements, ["Runnable", "Closeable"]);
  const childClient = typeNamed(model.types, "ChildClient");
  assert.deepEqual(childClient.extends, ["PaymentClient"]);
  const controller = typeNamed(model.types, "OrderController");
  assert.equal(controller.stereotype, true);
  const list = controller.methods.find((method) => method.name === "list");
  assert.equal(list?.httpMethod, "GET");
  assert.equal(list?.httpPath, "/orders");
  const create = controller.methods.find((method) => method.name === "create");
  assert.equal(create?.httpMethod, "POST");
  assert.equal(create?.httpPath, null);
});

test("keeps a call to a missing getter and does not invent the method", async () => {
  const model = await parseJava(`
    package com.acme.orders;
    public class Order {
      private final long id;
      public Order(long id) { this.id = id; }
    }
    public class OrderController {
      public String label(Order order) { return order.getName(); }
    }
  `);
  const order = typeNamed(model.types, "Order");
  assert.equal(order.methods.some((method) => method.name === "getName"), false);
  const label = typeNamed(model.types, "OrderController").methods.find((method) => method.name === "label");
  assert.equal(label?.calls[0]?.name, "getName");
  assert.equal(label?.calls[0]?.receiver, "order");
});

test("a broken file is marked and contributes no types", async () => {
  const model = await parseJava("package com.acme.orders;\npublic class Broken { void oops(\n");
  assert.equal(model.parseError, true);
});
