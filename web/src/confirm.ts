export async function confirmAction(message: string): Promise<boolean> {
  return await chooseAction(message, [{ value: "confirm", label: "Confirmer" }]) === "confirm";
}

export function chooseAction(message: string, choices: Array<{ value: string; label: string }>): Promise<string | null> {
  return new Promise((resolve) => {
    const dialog = document.createElement("dialog");
    dialog.className = "import-dialog";
    dialog.setAttribute("aria-labelledby", "confirmation-message");
    const form = document.createElement("form");
    form.method = "dialog";
    const text = document.createElement("p");
    text.id = "confirmation-message";
    text.textContent = message;
    const actions = document.createElement("div");
    actions.className = "api-key-actions";
    const cancel = document.createElement("button");
    cancel.className = "button button-quiet";
    cancel.value = "cancel";
    cancel.textContent = "Annuler";
    cancel.autofocus = true;
    actions.append(cancel);
    for (const choice of choices) {
      const button = document.createElement("button");
      button.className = "button button-primary";
      button.value = choice.value;
      button.textContent = choice.label;
      actions.append(button);
    }
    form.append(text, actions);
    dialog.append(form);
    dialog.addEventListener("close", () => {
      const answer = choices.some((choice) => choice.value === dialog.returnValue) ? dialog.returnValue : null;
      dialog.remove();
      resolve(answer);
    }, { once: true });
    document.body.append(dialog);
    dialog.showModal();
  });
}
