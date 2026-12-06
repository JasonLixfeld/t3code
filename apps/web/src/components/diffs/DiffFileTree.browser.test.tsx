import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";
import "~/index.css";

import { render } from "../../../test/render";
import { DiffFileTree } from "./DiffFileTree";
import { type DiffFind, matchesFindShortcut } from "./useDiffFind";

it("types a letter that is also the find binding into the Files search", async () => {
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "f", command: "preview.find", when: "previewFocus" },
  ]);
  const find: DiffFind = {
    state: null,
    open: () => false,
    close: () => {},
    search: () => {},
    selectMatch: () => {},
    navigate: () => {},
    shortcutLabel: null,
    matchesShortcut: (event) => matchesFindShortcut(event, keybindings, {}),
  };
  await using screen = await render(
    <div className="flex h-[600px] flex-col">
      <DiffFileTree
        entries={[{ path: "src/foo.ts", status: "modified" }]}
        onSelectFile={() => {}}
        ariaLabel="Changed files"
        find={find}
      />
    </div>,
  );
  await userEvent.click(screen.getByRole("button", { name: "Search files" }));
  const search = screen.getByRole("searchbox", { name: "Filter files by name" });
  await userEvent.type(search, "foo");
  await expect.element(search).toHaveValue("foo");
});
