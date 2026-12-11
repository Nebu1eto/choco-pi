import { getSelectListTheme } from "@earendil-works/pi-coding-agent";
import {
  Container,
  getKeybindings,
  Input,
  SelectList,
  type Focusable,
  type SelectItem,
  type SettingItem,
} from "@earendil-works/pi-tui";
import {
  filterModelChoices,
  modelChoiceValue,
  sortModelChoices,
  type ModelChoice,
} from "./model-search.ts";

class ModelPicker extends Container implements Focusable {
  private readonly input = new Input({ prompt: "Filter models: " });
  private list: SelectList;
  private readonly createList: (filter: string, initial?: boolean) => SelectList;

  constructor(createList: (filter: string, initial?: boolean) => SelectList) {
    super();
    this.createList = createList;
    this.list = createList("", true);
    this.input.focused = true;
    this.addChild(this.input);
    this.addChild(this.list);
  }

  get focused(): boolean {
    return this.input.focused;
  }

  set focused(value: boolean) {
    this.input.focused = value;
  }

  handleInput(data: string): void {
    const keys = getKeybindings();
    if (
      keys.matches(data, "tui.select.up") ||
      keys.matches(data, "tui.select.down") ||
      keys.matches(data, "tui.select.confirm") ||
      keys.matches(data, "tui.select.cancel")
    ) {
      this.list.handleInput(data);
      return;
    }
    const previous = this.input.getValue();
    this.input.handleInput(data);
    const filter = this.input.getValue();
    if (filter === previous) return;
    this.removeChild(this.list);
    this.list = this.createList(filter);
    this.addChild(this.list);
  }
}

export function modelPickerSubmenu(args: {
  choices: readonly ModelChoice[];
  onPick: (value: string) => void;
}): NonNullable<SettingItem["submenu"]> {
  return buildSubmenu(args);
}

function selectItem(choice: ModelChoice): SelectItem {
  const value = modelChoiceValue(choice);
  const item: SelectItem = { value, label: value };
  if (choice.label) item.description = choice.label;
  return item;
}

function buildSubmenu(args: {
  choices: readonly ModelChoice[];
  onPick: (value: string) => void;
}): NonNullable<SettingItem["submenu"]> {
  const choices = sortModelChoices(args.choices);
  return (currentValue, done) => {
    const theme = getSelectListTheme();
    const listTheme = {
      ...theme,
      noMatch: () => theme.noMatch("  No matching models"),
    };
    let settled = false;
    const finish = (value?: string) => {
      if (settled) return;
      settled = true;
      if (value !== undefined) args.onPick(value);
      done(value);
    };
    const createList = (filter: string, initial = false): SelectList => {
      const items =
        choices.length > 0
          ? filterModelChoices(choices, filter).map(selectItem)
          : [{ value: "", label: "no models available" }];
      const list = new SelectList(items, 8, listTheme);
      if (initial) {
        list.setSelectedIndex(
          items.findIndex((item) => item.value.toLowerCase() === currentValue.toLowerCase()),
        );
      }
      list.onSelect = (item) => {
        finish(choices.length > 0 ? item.value : undefined);
      };
      list.onCancel = () => {
        finish();
      };
      return list;
    };
    return choices.length > 0 ? new ModelPicker(createList) : createList("", true);
  };
}
