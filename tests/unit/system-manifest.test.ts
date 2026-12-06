// Tests Maven, Gradle, and Spring name readers. No build tool is executed.

import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import test from "node:test";
import { readGradle, readPom, readRepoManifest, readSpringConfig } from "../../src/main/system/manifests.ts";

test("reads coordinates, parent, modules, and dependencies", () => {
  const parsed = readPom(`
    <project>
      <!-- <groupId>com.evil</groupId> -->
      <parent>
        <groupId>com.parent</groupId>
        <artifactId>parent-bom</artifactId>
      </parent>
      <artifactId>orders-api</artifactId>
      <modules>
        <module>api</module>
      </modules>
      <dependencyManagement>
        <dependencies>
          <dependency>
            <groupId>com.managed</groupId>
            <artifactId>bom</artifactId>
          </dependency>
        </dependencies>
      </dependencyManagement>
      <dependencies>
        <dependency>
          <groupId>\${project.groupId}</groupId>
          <artifactId>shared-lib</artifactId>
        </dependency>
        <dependency>
          <groupId>\${missing}</groupId>
          <artifactId>skip-me</artifactId>
        </dependency>
      </dependencies>
    </project>
  `);
  assert.equal(parsed.groupId, "com.parent");
  assert.equal(parsed.artifactId, "orders-api");
  assert.deepEqual(parsed.modules, ["api"]);
  assert.deepEqual(parsed.dependencies, [{ groupId: "com.parent", artifactId: "shared-lib" }]);
});

test("a project's own groupId fills a dependency placeholder", () => {
  const parsed = readPom(`
    <project>
      <groupId>com.acme</groupId>
      <artifactId>orders-api</artifactId>
      <dependencies>
        <dependency>
          <groupId>\${project.groupId}</groupId>
          <artifactId>shared-lib</artifactId>
        </dependency>
      </dependencies>
    </project>
  `);
  assert.equal(parsed.groupId, "com.acme");
  assert.deepEqual(parsed.dependencies, [{ groupId: "com.acme", artifactId: "shared-lib" }]);
});

test("malformed XML returns empty coordinates and does not throw", () => {
  const parsed = readPom("<project><groupId>");
  assert.equal(parsed.groupId, "");
  assert.equal(parsed.artifactId, "");
  assert.deepEqual(parsed.dependencies, []);
});

test("reads Gradle group, name, and dependencies", () => {
  const parsed = readGradle(`
    rootProject.name = "payments-api"
    group = "com.acme"
    dependencies {
      implementation "com.acme:shared-lib:1.2.0"
      api "com.other:\${name}:1.0"
    }
  `);
  assert.equal(parsed.groupId, "com.acme");
  assert.equal(parsed.artifactId, "payments-api");
  assert.deepEqual(parsed.dependencies, [{ groupId: "com.acme", artifactId: "shared-lib" }]);
});

test("reads a Spring application name from properties and yaml", () => {
  assert.equal(readSpringConfig("server.port=8080\nspring.application.name=orders-api\n", "properties"), "orders-api");
  assert.equal(readSpringConfig("spring.application.name=${APP}\n", "properties"), null);
  assert.equal(
    readSpringConfig("spring:\n  application:\n    name: payments-api\nserver:\n  port: 1\n", "yaml"),
    "payments-api",
  );
  assert.equal(readSpringConfig("spring:\n  application:\n    name: ${APP}\n", "yaml"), null);
});

test("prefers Maven, then reads a module pom and a Spring name", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fid-manifest-"));
  try {
    fs.mkdirSync(path.join(root, "api"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "pom.xml"),
      `<project><groupId>com.acme</groupId><artifactId>parent</artifactId><modules><module>api</module></modules></project>`,
    );
    fs.writeFileSync(
      path.join(root, "api", "pom.xml"),
      `<project><artifactId>api</artifactId><dependencies><dependency><groupId>com.acme</groupId><artifactId>shared-lib</artifactId></dependency></dependencies></project>`,
    );
    fs.mkdirSync(path.join(root, "api", "src", "main", "resources"), { recursive: true });
    fs.writeFileSync(path.join(root, "api", "src", "main", "resources", "application.yml"), "spring:\n  application:\n    name: api-service\n");
    const manifest = readRepoManifest(root);
    assert.equal(manifest.build, "maven");
    assert.equal(manifest.groupId, "com.acme");
    assert.equal(manifest.artifactId, "parent");
    assert.equal(manifest.springName, "api-service");
    assert.equal(manifest.modules[0]?.artifactId, "api");
    assert.deepEqual(manifest.dependencies, [{ groupId: "com.acme", artifactId: "shared-lib" }]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
