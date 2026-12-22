import { expect, it } from "vite-plus/test";
import { assetsThreadsNamedIn, checkoutsNamedIn } from "./reviewReadRoots.ts";

it("opens a checkout the request names, and not the one around it or beside it", () => {
  const checkouts = ["/repo", "/repo/.worktrees/a", "/repo/.worktrees/a-2", "/trees/it's (b)"];
  const named = (request: string) => checkoutsNamedIn(request, "/trees/mine", checkouts);
  expect(named("Read /repo/.worktrees/a-2/docs/plan.md, not /trees/mine/plan.md.")).toEqual([
    "/repo/.worktrees/a-2",
  ]);
  expect(named("The plan is in /trees/it's (b).")).toEqual(["/trees/it's (b)"]);
  expect(named("Compare /repo/src and /repo/.worktrees/a")).toEqual([
    "/repo/.worktrees/a",
    "/repo",
  ]);
  expect(named("See /repository/notes, /repo.old/notes and /mirror/repo/notes")).toEqual([]);
});

it("finds the threads whose assets folder the request names", () => {
  const assets = "/var/x/T/threadlines-page-assets";
  const named = (request: string) => assetsThreadsNamedIn(request, assets);
  expect(named(`Brief: /private${assets}/08ff-56a8/brief.md`)).toEqual(["08ff-56a8"]);
  expect(named(`Everything in ${assets}/08ff-56a8.`)).toEqual(["08ff-56a8"]);
  expect(named(`${assets}/08ff-56a8.json, /fixtures/threadlines-page-assets/08ff-56a8/a`)).toEqual(
    [],
  );
});
