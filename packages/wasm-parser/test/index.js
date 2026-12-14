// @flow

const { existsSync, readFileSync } = require("fs");
const { assert } = require("chai");
const { join, dirname } = require("path");
const { spawnSync } = require("child_process");
const {
  getFixtures,
  compare,
  compareWithExpected,
} = require("@webassemblyjs/helper-test-framework");

const { makeBuffer } = require("@webassemblyjs/helper-buffer");
const {
  encodeVersion,
  encodeHeader,
  encodeUTF8Vec,
} = require("@webassemblyjs/wasm-gen/lib/encoder");
const constants = require("@webassemblyjs/helper-wasm-bytecode").default;
const wabt = require("wabt")();
const { parse } = require("@webassemblyjs/wast-parser");
const { decode } = require("../lib");
const { traverse } = require("@webassemblyjs/ast");

// remove the additional metadata from the wasm parser
function stripMetadata(ast) {
  traverse(ast, {
    // currently the WAT parser does not support function type definitions
    TypeInstruction(path) {
      path.remove();
    },

    Node({ node }) {
      delete node.raw;
      delete node.metadata;
      delete node.loc;

      // TODO(sven): needs refactor for https://github.com/xtuc/webassemblyjs/issues/405
      delete node.numeric;
    },

    BlockComment(path) {
      path.remove();
    },

    Instr(path) {
      if (path.node.id === "end") {
        path.remove();
      }
    },
  });

  return ast;
}

const wasmFeatures = {
  simd: true,
  threads: true,
};

// - Expected is wast-parser
// + Received is wasm-parser
describe("Binary decoder", () => {
  describe("from wast", () => {
    const testSuites = getFixtures(__dirname, "fixtures", "**", "actual.wat");

    // convert the WAT fixture to WASM
    const getActual = (f, suite) => {
      const module = wabt.parseWat(suite, f, wasmFeatures);
      const { buffer } = module.toBinary({ write_debug_names: true });

      // read the WASM file and strip custom metadata
      const ast = stripMetadata(decode(buffer));
      const actual = JSON.stringify(ast, null, 2);

      return actual;
    };

    // parse the wat file to create the expected AST
    const getExpected = (f) => {
      const ast = stripMetadata(parse(f));
      const expected = JSON.stringify(ast, null, 2);

      return expected;
    };

    compare(testSuites, getActual, getExpected);
  });

  describe("from wasm", () => {
    const testSuites = getFixtures(__dirname, "fixtures", "**", "actual.wasm");

    const getActual = (buffer, file) => {
      let decoderOptions = "";

      const decoderOptionsPath = join(dirname(file), "options");
      if (existsSync(decoderOptionsPath)) {
        decoderOptions = readFileSync(decoderOptionsPath, "utf8");
      }

      const ret = spawnSync("node", [
        join("packages", "cli", "lib", "wasmdump.js"),
        file,
        ...decoderOptions.split("\n"),
      ]);
      const stderr = ret.output[2].toString();
      const stdout = ret.output[1].toString();

      let out = "";

      if (decoderOptions !== "") {
        out += "Options: " + decoderOptions + "\n";
      }

      if (ret.status === 1) {
        return out + stderr;
      } else {
        return out + stdout;
      }
    };

    compareWithExpected(testSuites, getActual, "expected");
  });

  describe("section ordering", () => {
    it("should throw when the section are in the wrong order", () => {
      const buffer = makeBuffer(
        encodeHeader(),
        encodeVersion(1),
        [constants.sections.code, 0x01, 0x00],
        [constants.sections.func, 0x01, 0x00]
      );

      const fn = () => decode(buffer);

      assert.throws(fn, "Unexpected section: 0x3");
    });

    it("should keep checking the order after a tag section", () => {
      const buffer = makeBuffer(
        encodeHeader(),
        encodeVersion(1),
        [constants.sections.type, 0x04, 0x01, 0x60, 0x00, 0x00],
        [constants.sections.func, 0x02, 0x01, 0x00],
        [constants.sections.code, 0x04, 0x01, 0x02, 0x00, 0x0b],
        [constants.sections.tag, 0x03, 0x01, 0x00, 0x00],
        [constants.sections.global, 0x06, 0x01, 0x7f, 0x00, 0x41, 0x00, 0x0b]
      );

      const fn = () => decode(buffer);

      assert.throws(fn, "Unexpected section: 0x6");
    });
  });

  describe("exception handling tags", () => {
    // (module
    //   (type (func (param i32)))
    //   (import "env" "t" (tag (type 0)))
    //   (tag (type 0))
    //   (global i32 (i32.const 0))
    //   (export "e" (tag <exportedTag>)))
    const tagModule = (exportedTag) =>
      makeBuffer(
        encodeHeader(),
        encodeVersion(1),
        [constants.sections.type, 0x05, 0x01, 0x60, 0x01, 0x7f, 0x00],
        [
          constants.sections.import,
          0x0a,
          0x01,
          ...encodeUTF8Vec("env"),
          ...encodeUTF8Vec("t"),
          0x04,
          0x00,
          0x00,
        ],
        [constants.sections.tag, 0x03, 0x01, 0x00, 0x00],
        [constants.sections.global, 0x06, 0x01, 0x7f, 0x00, 0x41, 0x00, 0x0b],
        [constants.sections.export, 0x05, 0x01, 0x01, 0x65, 0x04, exportedTag]
      );

    it("should decode tag imports, the tag section and tag exports", () => {
      const ast = decode(tagModule(0x01));

      const imports = [];
      const exports = [];
      let globals = 0;

      traverse(ast, {
        ModuleImport({ node }) {
          imports.push(node);
        },
        ModuleExport({ node }) {
          exports.push(node);
        },
        Global() {
          globals++;
        },
      });

      assert.lengthOf(imports, 1);
      assert.equal(imports[0].module, "env");
      assert.equal(imports[0].name, "t");
      assert.equal(imports[0].descr.type, "TagImportDescr");
      assert.deepEqual(
        imports[0].descr.signature.params.map((p) => p.valtype),
        ["i32"]
      );
      assert.lengthOf(imports[0].descr.signature.results, 0);

      assert.equal(globals, 1);

      assert.lengthOf(exports, 1);
      assert.equal(exports[0].name, "e");
      assert.equal(exports[0].descr.exportType, "Tag");
      assert.equal(exports[0].descr.id.value, 1);
    });

    it("should throw on an export of an unknown tag", () => {
      assert.throws(() => decode(tagModule(0x02)), "unknown tag 2");
    });
  });

  describe("ignore section(s)", () => {
    const decoderOpts = {
      ignoreDataSection: true,
    };

    it("should eat the data section without overflowing", () => {
      const buffer = makeBuffer(
        encodeHeader(),
        encodeVersion(1),
        [constants.sections.data, 0x05, 0x01, 0x01, 0x41, 0x01, 0x00],
        [constants.sections.custom, 0x04, 0x01, 0x01, 97, 0x00, 0x00]
      );

      const ast = decode(buffer, decoderOpts);

      let foundCustomSection = false;

      traverse(ast, {
        SectionMetadata({ node }) {
          if (node.section === "custom") {
            foundCustomSection = true;
          }
        },
      });

      assert.isTrue(foundCustomSection, "Custom section was not detected");
    });
  });
});
