import { CATEGORIES, MODULE_ID, SETTINGS } from "../constants.mjs";
import { typeLabel } from "./describe.mjs";

const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;

/** The settings menu where a GM picks what the bin records. */
export class CategoriesConfig extends HandlebarsApplicationMixin(ApplicationV2) {
  static DEFAULT_OPTIONS = {
    id: `${MODULE_ID}-categories`,
    classes: ["nrb-categories"],
    tag: "form",
    window: { title: "NRB.Settings.Categories.Name", icon: "fa-solid fa-list-check", contentClasses: ["standard-form"] },
    position: { width: 520 },
    form: { handler: CategoriesConfig.#onSubmit, closeOnSubmit: true }
  };

  static PARTS = {
    body: { template: `modules/${MODULE_ID}/templates/categories.hbs` },
    footer: { template: "templates/generic/form-footer.hbs" }
  };

  async _prepareContext() {
    const values = game.settings.get(MODULE_ID, SETTINGS.categories);
    return {
      categories: Object.entries(CATEGORIES).map(([id, { types }]) => ({
        id, checked: values[id],
        label: `NRB.Category.${id}`,
        types: types.map(type => typeLabel(type, 2)).join(", ")
      })),
      buttons: [{ type: "submit", icon: "fa-solid fa-floppy-disk", label: "SETTINGS.Save" }]
    };
  }

  static async #onSubmit(event, form, formData) {
    await game.settings.set(MODULE_ID, SETTINGS.categories, foundry.utils.expandObject(formData.object));
  }
}
