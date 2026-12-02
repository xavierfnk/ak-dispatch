import { test } from "node:test";
import assert from "node:assert/strict";
import { chooseAction, confirmAction } from "../src/confirm.ts";

test("confirmation only approves an explicit confirm response", async () => {
  class Element {
    children: Element[] = [];
    value = "";
    returnValue = "";
    textContent = "";
    removed = false;
    onClose = () => {};
    setAttribute() {}
    append(...children: Element[]) { this.children.push(...children); }
    addEventListener(_name: string, callback: () => void) { this.onClose = callback; }
    showModal() {}
    remove() { this.removed = true; }
    close(value = "") { this.returnValue = value; this.onClose(); }
  }
  const body = new Element();
  const originalDocument = globalThis.document;
  Object.defineProperty(globalThis, "document", { configurable: true, value: { body, createElement: () => new Element() } });
  try {
    for (const [response, expected] of [["confirm", true], ["cancel", false], ["", false]] as const) {
      const answer = confirmAction("Attention");
      const dialog = body.children.at(-1)!;
      assert.equal(dialog.children[0].children[0].textContent, "Attention");
      dialog.close(response);
      assert.equal(await answer, expected);
      assert.equal(dialog.removed, true);
    }
    for (const response of ["local", "file", "cancel", "", "unexpected"]) {
      const answer = chooseAction("Choisir les cohortes", [{ value: "local", label: "Locales" }, { value: "file", label: "Fichier" }]);
      const dialog = body.children.at(-1)!;
      assert.deepEqual(dialog.children[0].children[1].children.map((button) => button.textContent), ["Annuler", "Locales", "Fichier"]);
      dialog.close(response);
      assert.equal(await answer, response === "local" || response === "file" ? response : null);
      assert.equal(dialog.removed, true);
    }
  } finally {
    Object.defineProperty(globalThis, "document", { configurable: true, value: originalDocument });
  }
});
