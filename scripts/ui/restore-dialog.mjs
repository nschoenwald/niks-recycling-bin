import { recordName, typeLabel } from "./describe.mjs";

const NAMES_SHOWN = 5;

function element(tag, text, className) {
  const el = document.createElement(tag);
  if ( text !== undefined ) el.textContent = text; // Never as HTML: names come from the world
  if ( className ) el.className = className;
  return el;
}

function names(targets) {
  const shown = targets.slice(0, NAMES_SHOWN).map(t => recordName(t.record)).join(", ");
  const more = targets.length - NAMES_SHOWN;
  return more > 0 ? _loc("NRB.Problem.More", { names: shown, count: more }) : shown;
}

/* -------------------------------------------- */

/** One problem with its choices. Attributes instead of properties, because DialogV2 takes over the HTML as text. */
function problemElement(problem, index) {
  const { kind, choices, choice, targets, missing, linkType } = problem;
  const { record } = targets[0];
  const group = element("fieldset", undefined, "nrb-problem");
  const data = {
    count: targets.length,
    type: typeLabel(record.type, targets.length),
    name: missing ? recordName(missing.record) : "",
    link: linkType ? typeLabel(linkType) : "",
    pack: record.packLabel ?? record.pack ?? ""
  };
  group.append(element("legend", _loc(`NRB.Problem.${kind}.Title`, data)));
  group.append(element("p", _loc(`NRB.Problem.${kind}.Text`, data)));
  group.append(element("p", names(targets), "nrb-names"));
  for ( const value of choices ) {
    const label = element("label", undefined, "nrb-choice");
    const input = element("input");
    input.setAttribute("type", "radio");
    input.setAttribute("name", `problem${index}`);
    input.setAttribute("value", value);
    if ( value === choice ) input.setAttribute("checked", "");
    label.append(input, element("span", _loc(`NRB.Problem.${kind}.${value}`, data)));
    group.append(label);
  }
  return group;
}

/* -------------------------------------------- */

/**
 * Show everything that stands in the way of a restore in one dialog, before anything is changed.
 * @param {{steps: object[], problems: Problem[]}} plan
 * @param {(targets: Target[]) => Promise<void>} copyJson
 * @returns {Promise<Record<string, string>|null>}   Choices by problem id, or null if the user backs out
 */
export async function askAboutProblems({ steps, problems }, copyJson) {
  const possible = (steps.length > 0) || problems.some(p => p.choices.length);
  const blocked = problems.filter(p => p.blocked).flatMap(p => p.targets);
  const content = element("div");
  const list = element("div", undefined, "nrb-problems");
  problems.forEach((problem, i) => list.append(problemElement(problem, i)));
  if ( blocked.length ) {
    const button = element("button", _loc("NRB.Action.CopyJson"), "nrb-copy");
    button.setAttribute("type", "button");
    list.append(button);
  }
  content.append(list);

  const cancel = { action: "cancel", label: possible ? "COMMON.Cancel" : "NRB.Action.Close", icon: "fa-solid fa-xmark",
    type: "button", default: !possible, callback: () => null };
  const restore = { action: "restore", label: "NRB.Action.Restore", icon: "fa-solid fa-trash-arrow-up", default: true,
    callback: (event, button) => Object.fromEntries(problems.map((problem, i) => {
      return [problem.id, button.form.elements[`problem${i}`]?.value || problem.choice];
    })) };
  const result = await foundry.applications.api.DialogV2.wait({
    classes: ["nrb-dialog"],
    modal: true, // Otherwise it could end up behind the bin's window, with the entries waiting for an answer
    window: { title: "NRB.Problem.Title", icon: "fa-solid fa-trash-arrow-up" },
    position: { width: 480 },
    content,
    buttons: possible ? [restore, cancel] : [cancel],
    render: (event, dialog) => {
      dialog.element.querySelector(".nrb-copy")?.addEventListener("click", () => copyJson(blocked));
    }
  });
  return result && (typeof result === "object") ? result : null;
}
