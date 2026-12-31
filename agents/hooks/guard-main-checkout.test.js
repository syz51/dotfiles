import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { changesBranch, findMainCheckoutViolation, isConversationScratchPath } from "./guard-main-checkout.js";

const HOOK = join(import.meta.dir, "guard-main-checkout.js");

// Fake stash commits in /main (anchored to refs/stash@{<n>} so non-stash branches named `stash`
// never match): stash@{0} is backed up directly; stash@{1} has no backup; stash@{2} has a backup
// ref pointing at another commit; stash@{3} has a symbolic backup ref; stash@{4} has an annotated
// tag backup ref; stash@{5} only has a sub-ref under its prefix.
const STASH_SHAS = {
  "refs/stash@{0}": "1111111111111111111111111111111111111111",
  "refs/stash@{1}": "2222222222222222222222222222222222222222",
  "refs/stash@{2}": "3333333333333333333333333333333333333333",
  "refs/stash@{3}": "4444444444444444444444444444444444444444",
  "refs/stash@{4}": "5555555555555555555555555555555555555555",
  "refs/stash@{5}": "6666666666666666666666666666666666666666",
};
const STASH_BACKUPS = {
  [`refs/stash-backup/${STASH_SHAS["refs/stash@{0}"]}`]: `refs/stash-backup/${STASH_SHAS["refs/stash@{0}"]} commit ${STASH_SHAS["refs/stash@{0}"]}`,
  [`refs/stash-backup/${STASH_SHAS["refs/stash@{2}"]}`]: `refs/stash-backup/${STASH_SHAS["refs/stash@{2}"]} commit aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`,
  [`refs/stash-backup/${STASH_SHAS["refs/stash@{3}"]}`]: `refs/stash-backup/${STASH_SHAS["refs/stash@{3}"]} commit ${STASH_SHAS["refs/stash@{3}"]} refs/stash`,
  [`refs/stash-backup/${STASH_SHAS["refs/stash@{4}"]}`]: `refs/stash-backup/${STASH_SHAS["refs/stash@{4}"]} tag bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb`,
  [`refs/stash-backup/${STASH_SHAS["refs/stash@{5}"]}`]: `refs/stash-backup/${STASH_SHAS["refs/stash@{5}"]}/nested commit ${STASH_SHAS["refs/stash@{5}"]}`,
};

// A fake git: /main is a clean main checkout whose default branch is main, /dirty one with a
// tracked change, /local one without origin/HEAD, /linked a linked worktree, /allowed a main
// checkout whose user allowed branch changes, /scratch/repo a main checkout in a temporary
// directory, and anything else is not a repository.
function fakeGit(dir, args) {
  const repos = {
    "/main": ["/main/.git", "/main/.git", "/main"],
    "/main/sub": ["/main/.git", "/main/.git", "/main"],
    "/dirty": ["/dirty/.git", "/dirty/.git", "/dirty"],
    "/local": ["/local/.git", "/local/.git", "/local"],
    "/linked": ["/main/.git/worktrees/linked", "/main/.git", "/linked"],
    "/allowed": ["/allowed/.git", "/allowed/.git", "/allowed"],
    "/scratch/repo": ["/scratch/repo/.git", "/scratch/repo/.git", "/scratch/repo"],
  };
  if (!repos[dir]) return undefined;
  if (args[0] === "rev-parse") {
    if (args[1] === "--verify") {
      if (dir !== "/main" && dir !== "/main/sub") return undefined;
      const ref = args.at(-1).replace(/\^\{commit\}$/, "");
      return STASH_SHAS[ref];
    }
    return repos[dir].join("\n");
  }
  if (args[0] === "for-each-ref") {
    if (dir !== "/main" && dir !== "/main/sub") return undefined;
    return STASH_BACKUPS[args.at(-1)];
  }
  if (args[0] === "config") return dir === "/allowed" ? "Allow" : undefined;
  if (args[0] === "symbolic-ref") return dir === "/local" ? undefined : "origin/main";
  if (args[0] === "status")
    return `# branch.oid abc\n# branch.head feature${dir === "/dirty" ? "\n1 .M N... 100644 100644 100644 a b a.txt" : ""}`;
  return undefined;
}
// Rows have one or two values, so test callbacks take `...row`: bun reads a declared
// parameter that a row does not fill as a `done` callback and waits for it.
const verdict = (command, cwd = "/main") => findMainCheckoutViolation(command, cwd, fakeGit, ["/scratch"]);

describe("in a main checkout it blocks", () => {
  test.each([
    ["git switch feature"],
    ["git switch -c feature"],
    ["git checkout feature"],
    ["git checkout -"],
    ["git checkout -b feature"],
    ["git checkout -bfeature"],
    ["git checkout -B feature origin/main"],
    ["git checkout -Bx"],
    ["git checkout --detach"],
    ["git checkout --det"],
    ["git checkout --orphan=gh-pages"],
    ["git checkout -q origin/main"],
    ["git checkout -t origin/feature"],
    ["git checkout ."],
    // a branch named before a `--` with no paths after it is still a switch
    ["git checkout feature --"],
    ["git checkout -b x --"],
    ["git checkout --detach --"],
    // discarding every change, as reset --hard does
    ["git checkout -f"],
    ["git checkout -fq"],
    ["git checkout --force"],
    ["git reset --hard"],
    ["git reset --hard origin/main"],
    ["git reset --har origin/main"],
    ["git reset --keep HEAD~1"],
    ["git reset --soft HEAD~1"],
    // a mixed reset to another commit moves the branch too
    ["git reset HEAD~3"],
    ["git reset --mixed origin/main"],
    ["git reset -q origin/main --"],
    ["git merge feature"],
    ["git merge --ff origin/main"],
    ["git merge --no-ff origin/main"],
    // the last of --ff, --no-ff and --ff-only wins, as in git
    ["git merge --ff-only --no-ff origin/main"],
    ["git merge --ff-only --ff origin/main"],
    ["git merge origin/main -- --ff-only"],
    // a fast-forward allows only listed options, spelled out: these merge, stash or squash
    ["git merge --ff-only -s ours origin/main"],
    ["git merge --ff-only --strategy=ours origin/main"],
    ["git pull --ff-only -s ours"],
    ["git merge --ff-only --autostash origin/main"],
    ["git pull --ff-only --autostash"],
    ["git -c merge.autostash=true merge --ff-only origin/main"],
    ["git --config-env=merge.autostash=V pull --ff-only"],
    ["git merge --ff-only --squash origin/main"],
    ["git merge --ff-o origin/main"],
    // an option value that spells --ff-only
    ["git merge --no-ff -m --ff-only feature"],
    ["git merge -m --ff-only feature"],
    ["git merge --ff-only -qs ours origin/main"],
    // pull's fetch force-updates a refspec's destination before the fast-forward check
    ["git pull --ff-only origin +other:main"],
    ["git pull --ff-only origin other:feature"],
    ["git pull --ff-only origin +main"],
    ["git rebase origin/main"],
    ["git rebase -i HEAD~3"],
    ["git pull"],
    ["git pull origin main"],
    ["git pull --no-ff"],
    ["git pull --rebase origin main"],
    ["git pull --ff-only --rebase=merges"],
    ["git pull --ff-only -r"],
    ["git pull --ff-only --no-ff"],
    // commits, cherry-picks, reverts, and am move HEAD in a shared main checkout (dotfiles-799)
    ["git commit"],
    ["git commit -m x"],
    ["git commit -am x"],
    ["git add . && git commit -m x"],
    ["git commit --amend --no-edit"],
    ["git commit --allow-empty -m empty"],
    ["git commit -m --dry-run"],
    ["git commit -am --dry-run"],
    ["git commit --message --dry-run"],
    ["git commit -- --dry-run"],
    ["git commit --dry-run --no-dry-run -m x"],
    ["git commit --dry-run=yes -m x"],
    ["git cherry-pick abc123"],
    ["git cherry-pick -n abc123"],
    ["git cherry-pick --continue"],
    ["git cherry-pick --skip"],
    ["git cherry-pick -- --abort"],
    ["git cherry-pick -X --abort abc123"],
    ["git revert HEAD"],
    ["git revert -n HEAD"],
    ["git revert --continue"],
    ["git revert --skip"],
    ["git revert -- --abort"],
    ["git revert --cleanup --quit HEAD"],
    ["git am patch.mbox"],
    ["git am --quiet patch.mbox"],
    ["git am --continue"],
    ["git am -r"],
    ["git am --skip"],
    ["git am -- --abort"],
    ["git am --directory --abort patch.mbox"],
    ["git am -p --quit patch.mbox"],
    // a switch that is not to a clean default branch
    ["git switch main", "/dirty"],
    ["git switch main", "/local"],
    ["git switch -f main"],
    ["git switch --discard-changes main"],
    ["git checkout -B main origin/main"],
    ["git checkout main --"],
    ["git stash"],
    ["git stash push -u -m wip"],
    ["git stash pop"],
    ["git stash apply stash@{0}"],
    ["git stash drop"],
    ["git stash -- show"],
    ["git bisect start HEAD v1.0"],
    ["git bisect good"],
    ["gh pr checkout 12"],
    ["gh pr co 12"],
    ["gh pr -R owner/repo checkout 12"],
    ["gh pr merge 12 --squash"],
    ["gh pr merge 12 --squash --delete-branch"],
    ["gh pr merge 12 --auto --squash"],
    // GH_REPO or a full PR URL alone does not set gh's --repo flag (CanDeleteLocalBranch stays true)
    ["GH_REPO=owner/repo gh pr merge 12 --squash"],
    ["env GH_REPO=owner/repo gh pr merge 12 --squash --delete-branch"],
    ["export GH_REPO=owner/repo; gh pr merge 12 --squash"],
    ["gh pr merge https://github.com/owner/repo/pull/12 --squash"],
    ["gh pr merge https://github.com/owner/repo/pull/12 --squash --delete-branch --match-head-commit abc123"],
    ["GH_REPO=owner/repo gh pr merge https://github.com/owner/repo/pull/12 --squash --delete-branch"],
    // -R/--repo after `--`, consumed as another flag's value, missing/empty, or after an unknown flag
    ["gh pr merge 12 -- -R owner/repo"],
    ["gh pr merge 12 -- --repo=owner/repo"],
    ["gh pr merge 12 -b -R owner/repo"],
    ["gh pr merge 12 --body --repo=owner/repo"],
    ["gh pr merge 12 -t -R"],
    ["gh pr merge 12 -bRowner/repo"],
    ["gh pr merge 12 -R"],
    ["gh pr merge 12 --repo"],
    ["gh pr merge 12 --repo="],
    ["gh pr merge 12 -R="],
    ["gh pr merge 12 -R ''"],
    ["gh pr merge 12 -R --squash"],
    ["gh pr merge 12 -R owner/repo --repo="],
    ["gh pr merge 12 --unknown -R owner/repo"],
    ["gh pr merge 12 -R owner/repo --unknown"],
    ["gh pr merge 12 -xR owner/repo"],
    // shell expansions or globs before or inside -R/--repo can drop/shift words or turn -R into another flag's value
    ["gh pr merge -b $BODY -R 12 --squash"],
    ["gh pr merge $FLAG -R 12 --squash"],
    ["gh pr merge {-s,-b} -R 12"],
    ["gh pr merge 377 --merge --match-head-commit \"$HEAD_SHA\" -R syz51/dotfiles"],
    ["gh pr merge --body * -R owner/repo 12"],
    ["gh pr merge 12 -R \"$REPO\""],
    ["gh pr merge 12 -R \"$REPO\" -R owner/repo"],
    ["gh pr merge 12 -R owner/repo --repo=\"$REPO\""],
    ["gh pr merge 12 -R '' --match-head-commit \"$HEAD_SHA\" -R owner/repo"],
    ["gh -R \"$REPO\" pr merge 12"],
    ["gh -R \"$REPO\" -R owner/repo pr merge 12"],
    ["gh pr merge 12 -R owner/repo*"],
    ["gh -R owner/repo* pr merge 12 -R owner/repo"],
    // gh reads -R and other options before the subcommand; checkout stays blocked and unknown leading flags fail closed
    ["gh -R owner/repo pr checkout 12"],
    ["gh --repo=owner/repo pr co 12"],
    ["gh --repo= pr merge 12"],
    ["gh -R= pr merge 12"],
    ["gh --foo=bar pr merge -d"],
    ["gh --foo=bar pr merge -d -R owner/repo"],
    // the program name ignores case, as macOS volumes do
    ["GIT switch feature"],
    ["Git reset --hard"],
    // the directory comes from -C, cd, a subdirectory or a wrapper
    ["git -C /main switch feature", "/elsewhere"],
    ["git -C sub checkout feature", "/main"],
    ["cd /main && git merge feature", "/elsewhere"],
    ["cd /main && gh pr checkout 12", "/elsewhere"],
    // zsh runs a pipeline's last part in the current shell, so its cd moves later commands
    ["true | cd /main; git reset --hard HEAD~1", "/linked"],
    ["true | cat | cd /main && git reset --hard HEAD~1", "/linked"],
    ["true | { cd /main; }; git reset --hard HEAD~1", "/linked"],
    ["true | pushd /main; gh pr merge 12", "/linked"],
    // a cd still moves the commands after it in its own subshell or background job
    ["(cd /main && git switch feature)", "/linked"],
    ["cd /main && git switch feature &", "/linked"],
    ["(cd /main; echo \"$(git reset --hard HEAD~1)\") | cat", "/linked"],
    ["(cd /main; x=$(git stash)) | cat", "/linked"],
    // a case pattern's ) does not end the subshell
    ["(cd /main; case a in a) ;; esac; git reset --hard HEAD~1)", "/linked"],
    // ( and ) inside ${...} do not end or open subshells, and \' inside $'...' stays quoted (dotfiles-308)
    ["(echo ${line#*)}; cd /linked); git reset --hard HEAD~1"],
    ["(cd /linked; echo ${x/(/y}); git reset --hard HEAD~1"],
    ["echo $'\\''; git reset --hard HEAD~1"],
    ["echo $'a\\\\'; git reset --hard HEAD~1"],
    ["echo ${x:-$(git reset --hard HEAD~1)}"],
    ["eval $'echo \\'\"\\'; git reset --hard HEAD~1'"],
    // array assignments keep substitutions, prefix commands, later commands, plain subshells, and fail-closed forms guarded (dotfiles-309)
    ["a=($(git reset --hard HEAD~1))"],
    ["a+=(`git reset --hard HEAD~1`)"],
    ['a=("$(git reset --hard HEAD~1)")'],
    ["a=(${x:-$(git reset --hard HEAD~1)})"],
    ["a=(<(git reset --hard HEAD~1))"],
    ["a=(>(git reset --hard HEAD~1))"],
    ["a=(=(git reset --hard HEAD~1))"],
    ["local -a a=($(git stash))"],
    ["cmd=(git switch feature); git switch feature"],
    ["cmd=(git switch feature); (git switch feature)"],
    ["cmd=(foo) git switch feature"],
    ["cmd+=(foo) git switch feature"],
    ["cmd=(foo)git switch feature"],
    ["(cmd=(git switch feature); cd /linked); git reset --hard HEAD~1"],
    ['echo "$(a=(case); echo hi)"; git reset --hard HEAD~1'],
    ["a= (git switch feature)"],
    ["'a='(git switch feature)"],
    ["a=(git switch feature"],
    ["bash -c 'a=(x && y\ngit reset --hard HEAD~1\n)'"],
    ["bash -c 'a=( (foo)\ngit reset --hard HEAD~1\n)'"],
    ["bash -c 'a=( =(true)\ngit reset --hard HEAD~1\n)'"],
    ["bash <<EOF; a=(\ngit reset --hard HEAD~1\nEOF\nbar\n)"],
    // a cd inside ( ) leaves the commands after the subshell in the main checkout
    ["(cd /tmp); git switch feature"],
    ["noglob git switch feature"],
    ["git switch feature", "/main/sub"],
    ["sh -c 'git switch feature'"],
    ["sudo git reset --hard"],
    ["eval eval git switch feature"],
    ["/usr/bin/git switch feature"],
    ["git -c core.pager=cat -P switch feature"],
    // only `-c claude.mainCheckout=allow` on the git command itself lets it through
    ["git -c claude.mainCheckout=deny switch feature"],
    ["git -c claude.mainCheckout switch feature"],
    ["git -c claude.mainCheckout=allow status && git switch feature"],
    ["git switch feature -c claude.mainCheckout=allow"],
    // git uses the last value, and a value from --config-env is not visible
    ["git -c claude.mainCheckout=allow -c claude.mainCheckout=deny switch feature"],
    ["git --config-env=claude.mainCheckout=ALLOW switch feature"],
    ["git -c claude.mainCheckout=allow --config-env claude.mainCheckout=ALLOW switch feature"],
  ])("%s", (...row) => {
    expect(verdict(...row)).toContain("a main checkout other threads share");
  });

  test("names the checkout and the ways out", () => {
    const reason = verdict("git switch feature", "/main/sub");
    expect(reason).toStartWith("`git switch feature`: it changes the branch of /main, a main checkout");
    expect(reason).toContain("Move into your own worktree first");
    expect(reason).toContain("If the user's own message asked for this change in this checkout (not a step that only follows from a request, and not another agent's brief), run it yourself as `git -c claude.mainCheckout=allow <subcommand> ...`");
    expect(reason).toContain("never ask the user to run it");
    expect(reason).not.toContain("gh pr checkout");
    expect(reason).not.toContain("they can run it themselves");
    expect(reason).toContain("Do not run it from a script to get past this guard.");
    expect(reason).toContain("A switch to the default branch may run here when no tracked file has changes.");
    expect(reason).not.toContain("git restore");
    expect(reason).not.toContain("--ff-only");
    expect(verdict("git merge origin/main")).toContain("A fast-forward, `git merge --ff-only <commit>`, may run here.");
    expect(verdict("git pull")).toContain("A fast-forward, `git pull --ff-only`, may run here.");
    expect(verdict("git checkout feature")).toContain("use `git restore <path>` or `git checkout -- <path>`");
    expect(verdict("git reset file.txt")).toContain("use `git restore --staged <path>` or `git reset -- <path>`");
  });

  test("sends gh pr merge to the agent's own worktree or the -R route", () => {
    for (const command of [
      "gh pr merge 12 --squash",
      "gh pr merge https://github.com/owner/repo/pull/12 --squash --delete-branch",
    ]) {
      const reason = verdict(command);
      expect(reason).toStartWith(`\`${command}\`: it merges a pull request from /main, a main checkout other threads share`);
      expect(reason).toContain("Run it from your own worktree");
      expect(reason).toContain("-R OWNER/REPO");
      expect(reason).toContain("--repo");
      expect(reason).toContain("full PR URL");
      expect(reason).toContain("GH_REPO");
      expect(reason).toContain("before any shell-expanded arguments");
      expect(reason).not.toContain("claude.mainCheckout=allow");
    }
  });

  test("gives gh pr checkout its route through git", () => {
    const reason = verdict("gh pr checkout 12");
    expect(reason).toContain("check it out with git: `git fetch origin pull/<N>/head:<branch>`, then `git -c claude.mainCheckout=allow switch <branch>`");
    expect(reason).toContain("Never ask the user to run it.");
    expect(reason).not.toContain("<subcommand>");
  });
});

describe("it allows", () => {
  test("commands over ssh, which change a repository on another host", () => {
    for (const command of ["ssh host 'cd ~/.config && git reset --hard'", "ssh host 'cd /main && git switch feature'",
      "ssh host git -C /main stash", "ssh host 'cd /main && gh pr merge 12'", "ssh host sudo -D /main git pull",
      "ssh host bash -s <<'EOF'\ncd /main\ngit rebase origin/main\nEOF"]) {
      expect(verdict(command)).toBeUndefined();
    }
    // the same commands here stay blocked, also beside an ssh command
    expect(verdict("ssh host ls && git reset --hard")).toBeDefined();
    expect(verdict("ssh -o ProxyCommand='git -C /main stash' host ls")).toBeDefined();
  });

  test.each([
    // read-only, file-level, finishing and ending forms
    ["git status"],
    ["git log --oneline origin/main..HEAD"],
    ["git diff"],
    ["git fetch origin"],
    ["git add ."],
    ["git commit --dry-run"],
    ["git commit --dry"],
    ["git commit -a --dry-run"],
    ["git commit --dry-run --short"],
    ["git commit -mfoo --dry-run"],
    ["git commit --no-dry-run --dry-run"],
    ["git commit --dry-run -- file.txt"],
    ["git cherry-pick --abort"],
    ["git cherry-pick --quit"],
    ["git revert --abort"],
    ["git revert --quit"],
    ["git am --abort"],
    ["git am --quit"],
    ["git am --show-current-patch"],
    ["git am --show-current-patch=raw"],
    ["git push origin HEAD"],
    ["git restore file.txt"],
    ["git checkout -- file.txt"],
    ["git checkout feature -- file.txt"],
    ["git checkout -f -- file.txt"],
    ["git checkout feature a.txt b.txt"],
    ["git checkout -p file.txt"],
    ["git checkout --patch"],
    ["git checkout"],
    ["git reset"],
    ["git reset -q"],
    ["git reset HEAD"],
    ["git reset HEAD file.txt"],
    ["git reset -- file.txt"],
    ["git reset HEAD~1 -- file.txt"],
    ["git reset -p"],
    ["git merge --abort"],
    ["git merge --continue"],
    // a fast-forward moves the branch ahead along its own history
    ["git merge --ff-only origin/main"],
    ["git merge --ff-only t3/81955246"],
    ["git merge --no-ff --ff-only origin/main"],
    ["git merge -q --ff-only origin/main"],
    ["git merge -qn --ff-only --no-autostash origin/main"],
    ["git merge origin/main --ff-only"],
    ["git pull --ff-only"],
    ["git pull -q --ff-only origin main"],
    ["git pull --ff-only --no-rebase"],
    ["git pull --ff-only --rebase=false"],
    ["git -C /main pull --ff-only", "/elsewhere"],
    ["cd /main && git fetch && git merge --ff-only origin/main", "/elsewhere"],
    // back to the default branch with no tracked changes
    ["git switch main"],
    ["git switch -q main"],
    ["git checkout main"],
    ["git -C /main switch main", "/elsewhere"],
    ["git rebase --abort"],
    ["git rebase --continue"],
    ["git rebase --skip"],
    ["git stash list"],
    ["git stash show -p"],
    ["git bisect log"],
    ["git bisect reset"],
    ["git worktree add ../wt -b feature"],
    ["git branch feature"],
    ["gh pr view 12"],
    ["gh pr view merge"],
    ["gh pr create --title merge"],
    // explicit -R/--repo on `gh pr merge` sets CanDeleteLocalBranch=false in gh (dotfiles-310)
    ["gh pr merge 12 -R owner/repo --squash"],
    ["gh pr merge 12 -R owner/repo --squash --delete-branch"],
    ["gh pr merge 12 -R owner/repo --squash --auto"],
    ["gh pr merge 12 -R owner/repo --squash --delete-branch --auto"],
    ["gh pr merge 12 -R owner/repo --squash --delete-branch --match-head-commit abc123"],
    ["gh pr merge 12 --repo owner/repo --squash"],
    ["gh pr merge 12 --repo=owner/repo --squash"],
    ["gh pr merge 12 --repo=owner/repo --squash --delete-branch"],
    ["gh pr merge 12 --repo=owner/repo --auto"],
    ["gh pr merge 12 -Rowner/repo --squash"],
    ["gh pr merge 12 -R=owner/repo --squash"],
    ["gh pr merge 12 -sdR owner/repo"],
    ["gh pr merge 12 -sRowner/repo"],
    ["gh pr merge 12 -dR=owner/repo"],
    ["gh pr merge 12 -R github.example.com/owner/repo --squash"],
    ["gh pr merge -R owner/repo -- 12"],
    ["gh pr -R owner/repo merge 12"],
    ["gh pr --repo owner/repo merge 12 --delete-branch"],
    ["gh pr --repo=owner/repo merge"],
    ["gh -R owner/repo pr merge 12"],
    ["gh -Rowner/repo pr merge 12 --auto"],
    ["gh --repo owner/repo pr merge 12 --squash --delete-branch"],
    ["gh --repo=owner/repo pr merge 12"],
    ["GH_REPO=other/repo gh pr merge 12 -R owner/repo --squash"],
    ["cd /main && gh pr merge 12 -R owner/repo --squash --delete-branch", "/elsewhere"],
    // full PR URL paired with explicit -R/--repo, or literal -R/--repo before later shell expansions (dotfiles-1046)
    ["gh pr merge https://github.com/owner/repo/pull/12 -R owner/repo --squash --delete-branch"],
    ["gh pr merge --repo owner/repo https://github.com/owner/repo/pull/12 --squash --delete-branch"],
    ["gh -R owner/repo pr merge https://github.com/owner/repo/pull/12 --squash"],
    ["gh pr merge 377 -R syz51/dotfiles --merge --match-head-commit \"$HEAD_SHA\""],
    ["gh pr merge 377 --repo=syz51/dotfiles --squash --body \"$BODY\""],
    ["gh -R syz51/dotfiles pr merge 377 --merge --match-head-commit \"$HEAD_SHA\""],
    ["gh pr -R syz51/dotfiles merge 377 --merge --body \"$BODY\""],
    ["gh pr merge 12 -sRowner/repo --match-head-commit \"$HEAD_SHA\""],
    ["gh pr merge 12 -R owner/repo --body \"fix foo*\""],
    ["git config --get claude.mainCheckout"],
    ["git config get claude.mainCheckout"],
    ["git config --get-all claude.mainCheckout"],
    ["git config claude.mainCheckout"],
    ["git config --show-origin claude.mainCheckout"],
    // the guard does not know the repository (`--git-dir`/`--work-tree`) or cwd is not a git repo
    ["git --git-dir=/main/.git switch feature"],
    ["git --work-tree /main switch feature"],
    ["git switch feature", "/not-a-repo"],
    // text, not a git command
    ["echo git switch feature"],
    ["grep -r 'git reset --hard' ."],
    // backticks after \' inside $'...' stay quoted text, not command substitutions (dotfiles-308 / board-feedback-1219)
    ["board add --body $'...T3 Code\\'s ... `gh pr merge`...'"],
    ["board add --body $'...T3 Code\\'s ... \\`gh pr merge\\`...'"],
    ["echo $'a\\' $(git reset --hard HEAD~1)'"],
    // zsh/bash array assignments do not execute their literal elements (dotfiles-309)
    ["cmd=(git switch feature); echo ${#cmd}"],
    ["local -a cmd=(git stash)"],
    ["typeset -a cmd=(git reset --hard HEAD~1)"],
    ["declare -a cmd=(git checkout feature)"],
    ["readonly -a cmd=(git rebase origin/main)"],
    ["cmd=(); cmd+=(git switch feature); echo ${#cmd}"],
    ["cmd=(\n  git # )\n  switch\n  feature\n); echo ${#cmd}"],
    ['echo "$(cmd=(git switch feature); echo ${#cmd})"'],
    // nested past what the parser follows: the guard fails open
    [`${"eval ".repeat(12)}git switch feature`],
  ])("%s", (...row) => {
    expect(verdict(...row)).toBeUndefined();
  });

  test.each([
    ["git switch feature", "/linked"],
    ["git commit -m x", "/linked"],
    ["git cherry-pick abc123", "/linked"],
    ["git revert HEAD", "/linked"],
    ["git am patch.mbox", "/linked"],
    ["git reset --hard origin/main", "/linked"],
    ["git rebase origin/main", "/linked"],
    ["git -C /linked stash", "/main"],
    ["gh pr checkout 12", "/linked"],
    ["gh pr merge 12 --squash", "/linked"],
    // a cd in a subshell, a background job or an earlier pipeline part moves nothing after it,
    // in zsh and bash alike
    ["cd /main | true; git reset --hard HEAD~1", "/linked"],
    ["cd /main |& true; git reset --hard HEAD~1", "/linked"],
    ["cd /main | git switch feature", "/linked"],
    ["(cd /main); git reset --hard HEAD~1", "/linked"],
    ["true | (cd /main); git reset --hard HEAD~1", "/linked"],
    ["cd /main & git reset --hard HEAD~1", "/linked"],
    ["{ cd /main; } | true; git reset --hard HEAD~1", "/linked"],
    ["(case a in a) cd /main;; esac); git reset --hard HEAD~1", "/linked"],
    ["git checkout -b feature", "/allowed"],
    ["git checkout -b repro", "/scratch/repo"],
    ["git stash", "/scratch/repo"],
  ])("%s in a linked worktree, an allowed repository or a temporary one", (...row) => {
    expect(verdict(...row)).toBeUndefined();
  });

  test.each([
    ["git -c claude.mainCheckout=allow switch --track origin/fork"],
    ["git -c Claude.MainCheckout=Allow checkout -b feature"],
    ["git -c core.pager=cat -c claude.mainCheckout=allow reset --hard origin/main"],
    ["git -C /main -c claude.mainCheckout=allow rebase origin/main", "/elsewhere"],
    ["cd /main && git -c claude.mainCheckout=allow stash", "/elsewhere"],
    ["git -c claude.mainCheckout=deny -c claude.mainCheckout=allow switch feature"],
    ["git -c claude.mainCheckout=allow checkout -f feature"],
    ["git -c claude.mainCheckout=allow switch feature", "/dirty"],
    ["git -c claude.mainCheckout=allow reset --keep origin/main", "/dirty"],
    ["git -c claude.mainCheckout=allow stash push -m why", "/dirty"],
    ["git -c claude.mainCheckout=allow stash pop", "/dirty"],
    ["git -c claude.mainCheckout=allow checkout -bfix", "/dirty"],
    ["git -c claude.mainCheckout=allow switch -cfix", "/dirty"],
    ["git -c claude.mainCheckout=allow commit -m x", "/dirty"],
    ["git -c claude.mainCheckout=allow commit -am x", "/dirty"],
    ["git -c claude.mainCheckout=allow cherry-pick abc123", "/dirty"],
    ["git -c claude.mainCheckout=allow revert HEAD", "/dirty"],
    ["git -c claude.mainCheckout=allow am patch.mbox", "/dirty"],
  ])("%s: a change the user asked for in this checkout", (...row) => {
    expect(verdict(...row)).toBeUndefined();
  });

  test.each([
    ["git -c claude.mainCheckout=allow reset --hard origin/main"],
    ["git -c claude.mainCheckout=allow reset --ha"],
    ["git -c claude.mainCheckout=allow checkout -f"],
    ["git -c claude.mainCheckout=allow checkout -qf feature"],
    ["git -c claude.mainCheckout=allow checkout --force feature"],
    ["git -c claude.mainCheckout=allow switch -f feature"],
    ["git -c claude.mainCheckout=allow switch --discard-changes feature"],
  ])("%s: a change the user asked for still keeps tracked changes", (...row) => {
    const reason = verdict(row[0], "/dirty");
    expect(reason).toContain("it would discard changes to tracked files in /dirty, a main checkout other threads share");
    expect(reason).toContain("`git -c claude.mainCheckout=allow stash push -m <why>`");
  });

  test.each([
    ["git -c claude.mainCheckout=allow stash drop stash@{0}"],
    ["git -c claude.mainCheckout=allow stash drop refs/stash@{0}"],
    ["git -c claude.mainCheckout=allow stash drop -q stash@{0}"],
    ["git -c claude.mainCheckout=allow stash drop --quiet stash@{0}"],
    ["git -c claude.mainCheckout=allow stash drop stash@{0} -q"],
    ["git -c claude.mainCheckout=allow stash drop stash@{0} --quiet"],
    ["git -c claude.mainCheckout=allow stash drop -- stash@{0}"],
    ["git -c claude.mainCheckout=allow stash drop -q -- stash@{0}"],
    ["git -C /main -c claude.mainCheckout=allow stash drop stash@{0}", "/elsewhere"],
    ["cd /main && git -c claude.mainCheckout=allow stash drop stash@{0}", "/elsewhere"],
    ["cd /main && git -c claude.mainCheckout=allow stash drop stash@{0} && git stash list", "/elsewhere"],
    ["git -c alias.sd='stash drop' -c claude.mainCheckout=allow sd stash@{0}"],
    ["find . -maxdepth 1 -print && git -c claude.mainCheckout=allow stash drop stash@{0}"],
    ["echo hi | xargs echo && git -c claude.mainCheckout=allow stash drop stash@{0}"],
  ])("%s: allows dropping one backed-up stash entry", (...row) => {
    expect(verdict(...row)).toBeUndefined();
  });

  test.each([
    ["git -c claude.mainCheckout=allow stash drop stash@{0} && git -c claude.mainCheckout=allow stash drop stash@{0}", "another `git stash drop`"],
    ["git -c claude.mainCheckout=allow stash push -m wip && git -c claude.mainCheckout=allow stash drop stash@{0}", "may shift `refs/stash`"],
    ["git -C /linked stash push -m wip && git -C /main -c claude.mainCheckout=allow stash drop stash@{0}", "may shift `refs/stash`"],
    ["git -c claude.mainCheckout=allow stash drop stash@{0} && git update-ref -d refs/stash-backup/1111111111111111111111111111111111111111", "may shift `refs/stash`"],
    ["for i in 0 1; do git -c claude.mainCheckout=allow stash drop stash@{0}; done", "shell loop or function"],
    ["while true; do git -c claude.mainCheckout=allow stash drop stash@{0}; done", "shell loop or function"],
    ["repeat 2; do git -c claude.mainCheckout=allow stash drop stash@{0}; done", "shell loop or function"],
    ["f() { git -c claude.mainCheckout=allow stash drop stash@{0}; }; f; f", "shell loop or function"],
    ["function f { git -c claude.mainCheckout=allow stash drop stash@{0}; }; f; f", "shell loop or function"],
    // repeating wrappers (xargs, find -exec/-execdir/-ok/-okdir, watch) (dotfiles-879)
    ["printf \"1\\n2\\n\" | xargs -I{} sh -c 'git -c claude.mainCheckout=allow stash drop stash@{0}'", "repeating wrapper"],
    ["printf \"1\\n2\\n\" | xargs -I{} sh -c 'git -c claude.mainCheckout=allow stash drop stash@{0}' _ {}", "repeating wrapper"],
    ["printf \"1\\n2\\n\" | xargs -n1 sh -c 'git -c claude.mainCheckout=allow stash drop stash@{0}' _", "repeating wrapper"],
    ["xargs -a items sh <<< 'git -c claude.mainCheckout=allow stash drop stash@{0}'", "repeating wrapper"],
    ["find . -maxdepth 1 -exec git -c claude.mainCheckout=allow stash drop stash@{0} \\;", "repeating wrapper"],
    ["find . -maxdepth 1 -ok git -c claude.mainCheckout=allow stash drop stash@{0} \\;", "repeating wrapper"],
    ["find . -maxdepth 1 -exec sh -c 'git -c claude.mainCheckout=allow stash drop stash@{0}' \\;", "repeating wrapper"],
    ["find . -maxdepth 1 -execdir git -C /main -c claude.mainCheckout=allow stash drop stash@{0} \\;", "repeating wrapper"],
    ["find . -maxdepth 1 -okdir git -C /main -c claude.mainCheckout=allow stash drop stash@{0} \\;", "repeating wrapper"],
    ["watch -n 1 git -c claude.mainCheckout=allow stash drop stash@{0}", "repeating wrapper"],
    ["watch -x sh -c 'git -c claude.mainCheckout=allow stash drop stash@{0}'", "repeating wrapper"],
  ])("%s: blocks chained stash mutations, loops, or repeating wrappers around a backed-up drop", (command, expected) => {
    expect(verdict(command)).toContain(expected);
  });

  test.each([
    ["git -c claude.mainCheckout=allow stash drop"],
    ["git -c claude.mainCheckout=allow stash drop -q"],
    ["git -c claude.mainCheckout=allow stash drop --"],
    ["git -c claude.mainCheckout=allow stash drop 0"],
    ["git -c claude.mainCheckout=allow stash drop HEAD"],
    ["git -c claude.mainCheckout=allow stash drop stash@{yesterday}"],
    ["git -c claude.mainCheckout=allow stash drop stash@{0} stash@{1}"],
    ["git -c claude.mainCheckout=allow stash drop --unknown stash@{0}"],
    ["git -c claude.mainCheckout=allow stash drop --qu stash@{0}"],
    ["git -c claude.mainCheckout=allow stash drop -- stash@{0} -q"],
    ["git -c claude.mainCheckout=allow stash drop stash@{1}"],
    ["git -c claude.mainCheckout=allow stash drop stash@{2}"],
    ["git -c claude.mainCheckout=allow stash drop stash@{3}"],
    ["git -c claude.mainCheckout=allow stash drop stash@{4}"],
    ["git -c claude.mainCheckout=allow stash drop stash@{5}"],
    ["git -c claude.mainCheckout=allow stash drop stash@{99}"],
    ["git -c claude.mainCheckout=allow stash clear"],
  ])("%s: a change the user asked for still keeps stashed work", (...row) => {
    expect(verdict(...row)).toContain("it deletes stashed work in /main");
  });

  test("plain stash drop stays refused even when a backup ref exists, and unbacked drop names its backup command", () => {
    expect(verdict("git stash drop stash@{0}")).toContain("a main checkout other threads share");
    expect(verdict("git stash clear")).toContain("a main checkout other threads share");
    expect(verdict("echo 'stash@{0}' | xargs git -c claude.mainCheckout=allow stash drop")).toContain("xargs adds words");
    const missing = verdict("git -c claude.mainCheckout=allow stash drop stash@{1}");
    expect(missing).toContain(`git update-ref refs/stash-backup/${STASH_SHAS["refs/stash@{1}"]} refs/stash@{1}`);
    const bare = verdict("git -c claude.mainCheckout=allow stash drop");
    expect(bare).toContain("git update-ref refs/stash-backup/<sha> refs/stash@{<n>}");
    const cleared = verdict("git -c claude.mainCheckout=allow stash clear");
    expect(cleared).toContain("`stash clear` is never allowed");
  });
});

describe("the override", () => {
  test.each([
    ["git config claude.mainCheckout allow"],
    ["git config --local claude.mainCheckout allow"],
    ["git config set claude.maincheckout allow"],
    ["git config --global Claude.MainCheckout allow"],
    ["git config --type=bool claude.mainCheckout allow"],
    ["git config --unset claude.mainCheckout"],
    ["git -C /linked config claude.mainCheckout allow"],
    ["git config claude.mainCheckout allow", "/not-a-repo"],
    ["git -c claude.mainCheckout=allow config claude.mainCheckout allow"],
  ])("only the user sets it: %s", (...row) => {
    const reason = verdict(...row);
    expect(reason).toContain("claude.mainCheckout in git config is the user's standing switch for the guard-main-checkout hook, and only the user sets it.");
    expect(reason).toContain("pass it on that git command instead: If the user's own message asked");
  });
});

describe("changesBranch", () => {
  test("checkout skips the values of its options", () => {
    expect(changesBranch("checkout", ["--conflict", "diff3"])).toBe(false);
    expect(changesBranch("checkout", ["--conflict", "diff3", "main"])).toBe(true);
  });
  test("commit, cherry-pick, revert and am change the branch except for safe forms (dotfiles-799)", () => {
    expect(changesBranch("commit", ["-m", "x"])).toBe(true);
    expect(changesBranch("commit", ["-am", "x"])).toBe(true);
    expect(changesBranch("commit", ["--dry-run"])).toBe(false);
    expect(changesBranch("commit", ["--dry-run", "--no-dry-run"])).toBe(true);
    expect(changesBranch("commit", ["-m", "--dry-run"])).toBe(true);
    expect(changesBranch("commit", ["--", "--dry-run"])).toBe(true);
    expect(changesBranch("cherry-pick", ["abc123"])).toBe(true);
    expect(changesBranch("cherry-pick", ["--abort"])).toBe(false);
    expect(changesBranch("cherry-pick", ["--quit"])).toBe(false);
    expect(changesBranch("cherry-pick", ["--continue"])).toBe(true);
    expect(changesBranch("revert", ["HEAD"])).toBe(true);
    expect(changesBranch("revert", ["--abort"])).toBe(false);
    expect(changesBranch("revert", ["--quit"])).toBe(false);
    expect(changesBranch("revert", ["--continue"])).toBe(true);
    expect(changesBranch("am", ["patch.mbox"])).toBe(true);
    expect(changesBranch("am", ["--abort"])).toBe(false);
    expect(changesBranch("am", ["--quit"])).toBe(false);
    expect(changesBranch("am", ["--show-current-patch"])).toBe(false);
    expect(changesBranch("am", ["--continue"])).toBe(true);
  });
  test("other subcommands never change the branch", () => {
    expect(changesBranch("status", [])).toBe(false);
    expect(changesBranch("add", ["."])).toBe(false);
    expect(changesBranch("fetch", ["origin"])).toBe(false);
    expect(changesBranch(undefined, [])).toBe(false);
  });
});

// Real repositories: a main checkout and a linked worktree of it. The hook treats its
// temporary directory as scratch space, so the repositories live outside the TMPDIR it gets.
describe("hook process", () => {
  const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" };
  const root = realpathSync(mkdtempSync(join(tmpdir(), "guard-main-checkout-")));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const otherTmp = join(root, "tmp");
  mkdirSync(otherTmp);
  const git = (cwd, ...args) => {
    const result = spawnSync("git", ["-c", "init.defaultBranch=main", "-c", "commit.gpgsign=false", ...args], { cwd, env: ENV, encoding: "utf8" });
    if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  };
  const main = join(root, "main");
  const linked = join(root, "linked");
  git(root, "init", "-q", main);
  writeFileSync(join(main, "a.txt"), "a");
  git(main, "add", ".");
  git(main, "commit", "-q", "-m", "a");
  git(main, "worktree", "add", "-q", linked, "-b", "feature");

  const run = (command, cwd, tmp = otherTmp, extraEnv = {}) => {
    const input = JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, cwd });
    const result = spawnSync(process.execPath, [HOOK], { input, encoding: "utf8", env: { ...ENV, TMPDIR: tmp, ...extraEnv } });
    return { code: result.status, stderr: result.stderr };
  };

  test("blocks a branch switch in the main checkout with exit 2 and the reason on stderr", () => {
    const result = run("git switch feature", main);
    expect(result.code).toBe(2);
    expect(result.stderr).toStartWith(`Blocked by the guard-main-checkout hook: \`git switch feature\`: it changes the branch of ${main}, a main checkout`);
  });

  test("blocks commit, cherry-pick, revert and am in the main checkout unless approved or safe (dotfiles-799)", () => {
    for (const cmd of [
      "git commit -m x",
      "git commit -am x",
      "git cherry-pick HEAD",
      "git revert HEAD",
      "git am patch.mbox",
    ]) {
      const blocked = run(cmd, main);
      expect(blocked.code, cmd).toBe(2);
      expect(blocked.stderr, cmd).toContain(`it changes the branch of ${main}, a main checkout`);
      expect(blocked.stderr, cmd).toContain("git -c claude.mainCheckout=allow");
    }
    for (const cmd of [
      "git -c claude.mainCheckout=allow commit -m x",
      "git -c claude.mainCheckout=allow cherry-pick HEAD",
      "git -c claude.mainCheckout=allow revert HEAD",
      "git -c claude.mainCheckout=allow am patch.mbox",
      "git commit --dry-run",
      "git cherry-pick --abort",
      "git cherry-pick --quit",
      "git revert --abort",
      "git revert --quit",
      "git am --abort",
      "git am --quit",
      "git am --show-current-patch",
    ]) {
      expect(run(cmd, main), cmd).toEqual({ code: 0, stderr: "" });
    }
    for (const cmd of [
      "git commit -m x",
      "git cherry-pick HEAD",
      "git revert HEAD",
      "git am patch.mbox",
    ]) {
      expect(run(cmd, linked), cmd).toEqual({ code: 0, stderr: "" });
    }
  });

  test("blocks a branch switch inside a function body", () => {
    for (const command of ["function f { git switch feature; }; f", "function f() { git switch feature; }; f", "function { git switch feature; }"]) {
      expect(run(command, main).code).toBe(2);
    }
    expect(run("function f { git status; }; f", main)).toEqual({ code: 0, stderr: "" });
  });

  test("allows a reset over ssh from the main checkout", () => {
    expect(run("ssh host 'cd ~/.config && git reset --hard'", main)).toEqual({ code: 0, stderr: "" });
    expect(run(`ssh host 'cd ${main} && git reset --hard HEAD~1'`, main)).toEqual({ code: 0, stderr: "" });
  });

  test("allows the same command in a linked worktree, and read-only commands in the main checkout", () => {
    expect(run("git switch -c other", linked)).toEqual({ code: 0, stderr: "" });
    expect(run("git status", main)).toEqual({ code: 0, stderr: "" });
    expect(run("ls", main)).toEqual({ code: 0, stderr: "" });
  });

  test("allows a fast-forward-only merge or pull in the main checkout, and blocks a plain one", () => {
    expect(run("git merge --ff-only feature", main)).toEqual({ code: 0, stderr: "" });
    expect(run("git pull --ff-only", main)).toEqual({ code: 0, stderr: "" });
    expect(run("git merge feature", main).code).toBe(2);
    expect(run("git pull", main).code).toBe(2);
  });

  test("allows a switch to the default branch only while no tracked file has changes", () => {
    git(main, "update-ref", "refs/remotes/origin/main", "HEAD");
    git(main, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    expect(run("git switch main", main)).toEqual({ code: 0, stderr: "" });
    expect(run("git switch feature", main).code).toBe(2);
    writeFileSync(join(main, "a.txt"), "changed");
    try {
      expect(run("git switch main", main).code).toBe(2);
    } finally {
      writeFileSync(join(main, "a.txt"), "a");
    }
  });

  test("allows branch changes in a repository the user allowed", () => {
    git(main, "config", "claude.mainCheckout", "allow");
    try {
      expect(run("git reset --hard", main)).toEqual({ code: 0, stderr: "" });
    } finally {
      git(main, "config", "--unset", "claude.mainCheckout");
    }
  });

  test("allows one branch change the user asked for, marked on the git command", () => {
    expect(run("git -c claude.mainCheckout=allow reset --hard", main)).toEqual({ code: 0, stderr: "" });
    expect(run("git reset --hard", main).code).toBe(2);
  });

  test("keeps tracked changes even in a change the user asked for", () => {
    writeFileSync(join(main, "a.txt"), "changed");
    try {
      const result = run("git -c claude.mainCheckout=allow reset --hard", main);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain("it would discard changes to tracked files");
      expect(run("git -c claude.mainCheckout=allow stash push -m why", main)).toEqual({ code: 0, stderr: "" });
    } finally {
      writeFileSync(join(main, "a.txt"), "a");
    }
  });

  test("allows branch changes in a repository under its temporary directory", () => {
    expect(run("git switch feature", main, root)).toEqual({ code: 0, stderr: "" });
  });

  test("allows branch changes in Antigravity and T3 conversation scratch/ clones, while blocking real shared checkouts and symlinks out of scratch/ (dotfiles-1068)", () => {
    const fakeHome = join(root, "fake-home");
    const t3ScratchClone = join(
      fakeHome,
      ".t3",
      "userdata",
      "providers",
      "antigravity",
      "ac0a3dfd",
      "antigravity-acp",
      "brain",
      "a7ed4f55-c6e1-458d-8c4d-b4add1ea82f4",
      "scratch",
      "release-clone",
    );
    const cliScratchClone = join(fakeHome, ".gemini", "antigravity-cli", "brain", "conv-cli-1", "scratch", "cli-clone");
    const nonScratchBrainClone = join(
      fakeHome,
      ".t3",
      "userdata",
      "providers",
      "antigravity",
      "ac0a3dfd",
      "antigravity-acp",
      "brain",
      "a7ed4f55-c6e1-458d-8c4d-b4add1ea82f4",
      "not-scratch",
      "repo",
    );
    for (const cloneDir of [t3ScratchClone, cliScratchClone, nonScratchBrainClone]) {
      mkdirSync(cloneDir, { recursive: true });
      git(cloneDir, "init", "-q", ".");
      writeFileSync(join(cloneDir, "f.txt"), "f\n");
      git(cloneDir, "add", ".");
      git(cloneDir, "commit", "-q", "-m", "init");
    }

    const scratchLinkToMain = join(
      fakeHome,
      ".t3",
      "userdata",
      "providers",
      "antigravity",
      "ac0a3dfd",
      "antigravity-acp",
      "brain",
      "a7ed4f55-c6e1-458d-8c4d-b4add1ea82f4",
      "scratch",
      "link-to-main",
    );
    symlinkSync(main, scratchLinkToMain);

    const t3Overlay = join(root, "t3-on-overlay.toml");
    writeFileSync(t3Overlay, 'schema_version = 1\n[[cockpits]]\nid = "t3"\nenabled = true\n');
    const homeEnv = { HOME: fakeHome, T3CODE_HOME: "", COCKPIT_PATHS_LOCAL: t3Overlay };

    // T3 conversation scratch/ clone -> allowed directly and via `git -C` from main
    expect(run("git checkout -b release/v0.1.4", t3ScratchClone, otherTmp, homeEnv)).toEqual({ code: 0, stderr: "" });
    expect(run(`git -C ${t3ScratchClone} checkout -b release/v0.1.4`, main, otherTmp, homeEnv)).toEqual({ code: 0, stderr: "" });

    // Antigravity CLI conversation scratch/ clone -> allowed
    expect(run("git checkout -b release/v0.1.4", cliScratchClone, otherTmp, homeEnv)).toEqual({ code: 0, stderr: "" });

    // Isolated home (as used by `agy-run`) symlinking $HOME/.gemini/antigravity-cli to the real cli dir -> allowed
    const isolatedHome = join(root, "isolated-home");
    mkdirSync(join(isolatedHome, ".gemini"), { recursive: true });
    symlinkSync(join(fakeHome, ".gemini", "antigravity-cli"), join(isolatedHome, ".gemini", "antigravity-cli"));
    expect(run("git checkout -b release/v0.1.4", cliScratchClone, otherTmp, { HOME: isolatedHome, T3CODE_HOME: "" })).toEqual({
      code: 0,
      stderr: "",
    });

    // Symlink inside scratch/ pointing to the real shared main checkout -> still blocked
    const symlinkBlocked = run("git checkout -b release/v0.1.4", scratchLinkToMain, otherTmp, homeEnv);
    expect(symlinkBlocked.code).toBe(2);
    expect(symlinkBlocked.stderr).toContain(main);

    // Non-scratch directory under brain/<id>/ -> still blocked
    const nonScratchBlocked = run("git checkout -b release/v0.1.4", nonScratchBrainClone, otherTmp, homeEnv);
    expect(nonScratchBlocked.code).toBe(2);
    expect(nonScratchBlocked.stderr).toContain("a main checkout other threads share");

    // Real shared main checkout -> still blocked
    const mainBlocked = run("git checkout -b release/v0.1.4", main, otherTmp, homeEnv);
    expect(mainBlocked.code).toBe(2);
    expect(mainBlocked.stderr).toContain(main);
  });

  test("allows commands outside a repository", () => {
    expect(run("git switch feature", root)).toEqual({ code: 0, stderr: "" });
  });

  test("allows dropping one named stash entry only after backing it up under refs/stash-backup/<sha> (dotfiles-788)", () => {
    writeFileSync(join(main, "a.txt"), "stashed");
    git(main, "stash", "push", "-q", "-m", "drop-me");
    const sha = spawnSync("git", ["rev-parse", "--verify", "stash@{0}^{commit}"], { cwd: main, env: ENV, encoding: "utf8" }).stdout.trim();
    const backupRef = `refs/stash-backup/${sha}`;
    try {
      expect(run("git stash drop stash@{0}", main).code).toBe(2);
      expect(run("git -c claude.mainCheckout=allow stash drop", main).code).toBe(2);
      const unbacked = run("git -c claude.mainCheckout=allow stash drop stash@{0}", main);
      expect(unbacked.code).toBe(2);
      expect(unbacked.stderr).toContain(`git update-ref ${backupRef} refs/stash@{0}`);

      // A symbolic ref to refs/stash would vanish with the drop, so it does not count.
      git(main, "symbolic-ref", backupRef, "refs/stash");
      expect(run("git -c claude.mainCheckout=allow stash drop stash@{0}", main).code).toBe(2);
      git(main, "symbolic-ref", "-d", backupRef);

      // A direct backup ref lets the named drop through, while plain drop, stash clear, loops, and repeating wrappers stay refused.
      git(main, "update-ref", backupRef, "refs/stash@{0}");
      expect(run("git stash drop stash@{0}", main).code).toBe(2);
      expect(run("git -c claude.mainCheckout=allow stash clear", main).code).toBe(2);
      expect(run("for i in 1 2; do git -c claude.mainCheckout=allow stash drop stash@{0}; done", main).code).toBe(2);
      expect(run("printf \"1\\n2\\n\" | xargs -I{} sh -c 'git -c claude.mainCheckout=allow stash drop stash@{0}'", main).code).toBe(2);
      expect(run("find . -maxdepth 1 -exec git -c claude.mainCheckout=allow stash drop stash@{0} \\;", main).code).toBe(2);
      expect(run("watch -n 1 git -c claude.mainCheckout=allow stash drop stash@{0}", main).code).toBe(2);
      expect(run("git -c claude.mainCheckout=allow stash drop stash@{0}", main)).toEqual({ code: 0, stderr: "" });
      expect(run("git -c claude.mainCheckout=allow stash drop -q -- stash@{0}", main)).toEqual({ code: 0, stderr: "" });

      git(main, "stash", "drop", "-q", "stash@{0}");
      expect(spawnSync("git", ["stash", "list"], { cwd: main, env: ENV, encoding: "utf8" }).stdout.trim()).toBe("");
      expect(spawnSync("git", ["rev-parse", "--verify", `${backupRef}^{commit}`], { cwd: main, env: ENV, encoding: "utf8" }).stdout.trim()).toBe(sha);

      // With no refs/stash, a branch named `stash` does not satisfy `stash@{0}` resolution.
      const headSha = spawnSync("git", ["rev-parse", "HEAD"], { cwd: main, env: ENV, encoding: "utf8" }).stdout.trim();
      git(main, "branch", "stash");
      git(main, "update-ref", `refs/stash-backup/${headSha}`, "HEAD");
      try {
        expect(run("git -c claude.mainCheckout=allow stash drop stash@{0}", main).code).toBe(2);
      } finally {
        spawnSync("git", ["branch", "-D", "stash"], { cwd: main, env: ENV });
        spawnSync("git", ["update-ref", "-d", `refs/stash-backup/${headSha}`], { cwd: main, env: ENV });
      }
    } finally {
      spawnSync("git", ["stash", "clear"], { cwd: main, env: ENV });
      spawnSync("git", ["update-ref", "-d", backupRef], { cwd: main, env: ENV });
      writeFileSync(join(main, "a.txt"), "a");
    }
  });

  test("allows gh pr merge with explicit -R/--repo in the main checkout, and blocks plain, full-URL, or GH_REPO merges (dotfiles-310, dotfiles-1046)", () => {
    const plain = run("gh pr merge 12 --squash", main);
    expect(plain.code).toBe(2);
    expect(plain.stderr).toContain("-R OWNER/REPO");
    expect(plain.stderr).toContain("full PR URL");
    const urlOnly = run("gh pr merge https://github.com/owner/repo/pull/12 --squash --delete-branch", main);
    expect(urlOnly.code).toBe(2);
    expect(urlOnly.stderr).toContain("-R OWNER/REPO");
    expect(urlOnly.stderr).toContain("full PR URL");
    expect(run("GH_REPO=owner/repo gh pr merge 12 --squash", main).code).toBe(2);
    expect(run("gh pr merge 12 -R owner/repo --squash", main)).toEqual({ code: 0, stderr: "" });
    expect(run("gh pr merge 12 -R owner/repo --squash --delete-branch", main)).toEqual({ code: 0, stderr: "" });
    expect(run("gh pr merge 12 --repo owner/repo --auto", main)).toEqual({ code: 0, stderr: "" });
    expect(run("gh pr merge 12 --repo=owner/repo --delete-branch", main)).toEqual({ code: 0, stderr: "" });
    expect(run("gh pr merge https://github.com/owner/repo/pull/12 -R owner/repo --squash --delete-branch", main)).toEqual({ code: 0, stderr: "" });
    expect(run("gh pr merge 377 -R syz51/dotfiles --merge --match-head-commit \"$HEAD_SHA\"", main)).toEqual({ code: 0, stderr: "" });
    expect(run("gh pr merge 377 --merge --match-head-commit \"$HEAD_SHA\" -R syz51/dotfiles", main).code).toBe(2);
  });

  test("blocks globbed git and gh command names through the prefilter in the main checkout (dotfiles-305)", () => {
    for (const [cmd, dir, expected] of [
      ["[g]it reset --hard HEAD~1", main, `it changes the branch of ${main}, a main checkout`],
      [`cd ${main}; [g]it reset --hard HEAD~1`, root, `it changes the branch of ${main}, a main checkout`],
      ["/usr/bin/gi? switch feature", main, `it changes the branch of ${main}, a main checkout`],
      ["/usr/bin/g* commit -m x", main, `it changes the branch of ${main}, a main checkout`],
      ["[g]it config claude.mainCheckout allow", main, "only the user sets it"],
      ["[g]h pr checkout 12", main, `it changes the branch of ${main}, a main checkout`],
      ["/opt/homebrew/bin/g? pr merge 12 --squash", main, `it merges a pull request from ${main}`],
      ["/opt/homebrew/bin/g* pr checkout 12", main, `it changes the branch of ${main}, a main checkout`],
      ["/opt/homebrew/bin/* pr merge 12 --squash", main, `it merges a pull request from ${main}`],
    ]) {
      const blocked = run(cmd, dir);
      expect(blocked.code, cmd).toBe(2);
      expect(blocked.stderr, cmd).toStartWith("Blocked by the guard-main-checkout hook:");
      expect(blocked.stderr, cmd).toContain(expected);
    }

    for (const [cmd, dir] of [
      ["[g]it status", main],
      ["/usr/bin/gi? log -n 1", main],
      ["[g]it switch feature", linked],
      ["[g]h pr view 12", main],
      ["[g]h pr merge 12 -R owner/repo --squash", main],
      ["[!g]it switch feature", main],
      ["[!g]h pr checkout 12", main],
      ["ls *.txt", main],
    ]) {
      expect(run(cmd, dir), cmd).toEqual({ code: 0, stderr: "" });
    }
  });

  test("blocks shell-expanded and globbed git and gh subcommands through the CLI prefilter in main checkouts and unknown dirs, while allowing them in linked worktrees (dotfiles-1186)", () => {
    const dynamicCommands = [
      "git [c]ommit -m x",
      "git $SUB -m x",
      "git switc? feat",
      "git checkou* feat",
      "gh [p]r checkout 123",
      "gh pr [c]heckout 123",
      "gh pr $SUB 123",
      "gh $GRP checkout 123",
    ];
    for (const cmd of dynamicCommands) {
      const mainBlocked = run(cmd, main);
      expect(mainBlocked.code, cmd).toBe(2);
      expect(mainBlocked.stderr, cmd).toStartWith("Blocked by the guard-main-checkout hook:");
      expect(mainBlocked.stderr, cmd).toContain("shell expansion or a glob");
      expect(mainBlocked.stderr, cmd).toContain(main);

      const unknownBlocked = run(`cd "$D" && ${cmd}`, linked);
      expect(unknownBlocked.code, `unknown: ${cmd}`).toBe(2);
      expect(unknownBlocked.stderr, `unknown: ${cmd}`).toContain("target directory is unknown");
      expect(unknownBlocked.stderr, `unknown: ${cmd}`).toContain("shell expansion or a glob");

      expect(run(cmd, linked), `linked: ${cmd}`).toEqual({ code: 0, stderr: "" });
    }

    // Setting claude.mainCheckout via a dynamic git subcommand is refused everywhere, including linked worktrees.
    for (const cmd of [
      "git $SUB claude.mainCheckout allow",
      "git [c]onfig --global claude.mainCheckout allow",
    ]) {
      const blocked = run(cmd, linked);
      expect(blocked.code, cmd).toBe(2);
      expect(blocked.stderr, cmd).toContain("only the user sets it");
    }

    // Literal read-only subcommands and remote ssh commands remain allowed.
    for (const cmd of [
      "git status",
      "git diff",
      'gh pr view "$PR"',
      'gh api "repos/$OWNER/$REPO/pulls/$PR"',
      'gh api --jq ".[]" repos/owner/repo',
      'gh api --paginate "repos/$OWNER/$REPO/pulls"',
      'gh issue --state "$STATE" list',
      "echo 12345 | xargs -I{} gh api -q '.check_runs[].conclusion' --paginate repos/o/r/check-suites/{}/check-runs",
      "ssh host 'cd /main && git $SUB -m x'",
      "ssh host 'cd /main && gh pr $SUB 123'",
    ]) {
      expect(run(cmd, main), cmd).toEqual({ code: 0, stderr: "" });
    }
  });

  test("blocks xargs and env -S commands through the prefilter in the main checkout and allows benign xargs (dotfiles-1075)", () => {
    for (const [cmd, expected] of [
      ["xargs sudo < cmds", "xargs runs the words it reads"],
      ["env -Sxargs sudo < cmds", "xargs runs the words it reads"],
      ["env -S 'xargs\\_sudo' < cmds", "xargs runs the words it reads"],
      ["x\\\nargs sudo < cmds", "xargs runs the words it reads"],
      ['x"a"rgs sudo < cmds', "xargs runs the words it reads"],
      ["x\\args sudo < cmds", "xargs runs the words it reads"],
      ["cat args.txt | xargs git", "xargs adds the git subcommand"],
      ["env -Sgit switch feature", `it changes the branch of ${main}, a main checkout`],
      ["env -S 'git\\_switch\\_feature'", `it changes the branch of ${main}, a main checkout`],
      ["env -Sgh pr checkout 12", `it changes the branch of ${main}, a main checkout`],
      ["env -S 'gh\\_pr\\_checkout\\_12'", `it changes the branch of ${main}, a main checkout`],
    ]) {
      const blocked = run(cmd, main);
      expect(blocked.code, cmd).toBe(2);
      expect(blocked.stderr, cmd).toStartWith("Blocked by the guard-main-checkout hook:");
      expect(blocked.stderr, cmd).toContain(expected);
    }

    for (const [cmd, dir] of [
      ["find . | xargs grep foo", main],
      ["ls | xargs rm -f", main],
      ["git ls-files | xargs wc -l", main],
      ["git ls-files | xargs git status", main],
      ["xargs < cmds", main],
      ["xargs sudo < cmds", linked],
      ["env -Sxargs sudo < cmds", linked],
      ["env -Sgit switch feature", linked],
    ]) {
      expect(run(cmd, dir), cmd).toEqual({ code: 0, stderr: "" });
    }
  });

  test("blocks git reset --hard after cd into main checkout via eval, source, or piped loop (dotfiles-306)", () => {
    expect(run(`eval cd ${main}; git reset --hard HEAD~1`, linked).code).toBe(2);
    expect(run(`eval cd ${main}; git reset --hard HEAD~1`, root).code).toBe(2);
    expect(run(`source /dev/stdin <<< 'cd ${main}'; git reset --hard HEAD~1`, linked).code).toBe(2);
    expect(run(`while read l; do cd ${linked}; done <<< a | cat; git reset --hard HEAD~1`, main).code).toBe(2);
    expect(run(`eval cd ${linked}; git reset --hard HEAD~1`, root)).toEqual({ code: 0, stderr: "" });
  });

  test("tracks pushd/popd and cd -, fails closed on unknown local dirs, and exempts remote ssh (dotfiles-292)", () => {
    const popdMain = run(`cd ${main}; pushd /tmp; popd; git reset --hard HEAD~1`, linked);
    expect(popdMain.code).toBe(2);
    expect(popdMain.stderr).toContain(main);
    expect(run(`cd ${linked}; pushd /tmp; popd; git reset --hard HEAD~1`, main)).toEqual({ code: 0, stderr: "" });

    const cdDashMain = run(`cd ${main}; cd /tmp; cd -; git reset --hard HEAD~1`, linked);
    expect(cdDashMain.code).toBe(2);
    expect(cdDashMain.stderr).toContain(main);
    expect(run("cd /tmp; cd -; git reset --hard HEAD~1", linked)).toEqual({ code: 0, stderr: "" });

    const dynDir = run('cd "$D" && git reset --hard HEAD~1', linked);
    expect(dynDir.code).toBe(2);
    expect(dynDir.stderr).toContain("target directory is unknown");
    expect(run("popd; git reset --hard HEAD~1", linked).code).toBe(2);
    expect(run("cd -; gh pr checkout 12", linked).code).toBe(2);
    expect(run('cd "$D" && git status', main)).toEqual({ code: 0, stderr: "" });
    expect(run("ssh sai 'cd repo && git reset --hard'", linked)).toEqual({ code: 0, stderr: "" });
    expect(run(`ssh sai 'cd ${main} && git reset --hard HEAD~1'`, linked)).toEqual({ code: 0, stderr: "" });
  });

  test("refuses git worktree remove while another process or active T3 thread uses the worktree, allows caller tree and unused, fails open with warning on error (dotfiles-423)", () => {
    const isolatedT3Home = join(root, "t3-empty-home");
    mkdirSync(isolatedT3Home, { recursive: true });
    const cleanEnv = { T3CODE_HOME: isolatedT3Home, T3CODE_THREAD_ID: "" };

    // Unused worktree -> allowed cleanly (works with real lsof if installed; otherwise fake lsof below).
    const hasLsof = spawnSync("lsof", ["-n", "-P", "-a", "-d", "cwd", "-FpRcn"], { encoding: "utf8" }).status === 0;
    if (hasLsof) {
      expect(run(`git worktree remove ${linked}`, main, otherTmp, cleanEnv)).toEqual({ code: 0, stderr: "" });
      // Caller's own process tree running from inside `linked` -> allowed
      expect(run(`git -C ${main} worktree remove ${linked}`, linked, otherTmp, cleanEnv)).toEqual({ code: 0, stderr: "" });

      // Another running process whose cwd is inside `linked` -> refused (plain & --force)
      const sleeper = spawn("/bin/sh", ["-c", "sleep 30"], { cwd: linked, stdio: "ignore" });
      try {
        expect(sleeper.pid).toBeGreaterThan(0);
        const plain = run(`git worktree remove ${linked}`, main, otherTmp, cleanEnv);
        expect(plain.code).toBe(2);
        expect(plain.stderr).toContain(`PID ${sleeper.pid}`);
        expect(plain.stderr).toContain("Leave this worktree in place");

        const forced = run(`git worktree remove --force ${linked}`, main, otherTmp, cleanEnv);
        expect(forced.code).toBe(2);
        expect(forced.stderr).toContain(`PID ${sleeper.pid}`);
      } finally {
        try { sleeper.kill("SIGKILL"); } catch {}
      }
    }

    // Active T3 running thread bound to `linked` -> refused even with no active process in `linked`
    const t3Home = join(root, "t3-active-home");
    const dbDir = join(t3Home, "userdata");
    mkdirSync(dbDir, { recursive: true });
    const db = new Database(join(dbDir, "statev2.sqlite"));
    db.run(`
      CREATE TABLE orchestration_v2_projection_threads (
        thread_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        deleted_at TEXT,
        payload_json TEXT NOT NULL
      );
      CREATE TABLE orchestration_v2_projection_runs (
        run_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        status TEXT NOT NULL
      );
    `);
    db.query("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, NULL, ?)").run(
      "mcp:child-running-423",
      "Child thread",
      JSON.stringify({ worktreePath: linked }),
    );
    db.run("INSERT INTO orchestration_v2_projection_runs VALUES ('run-1', 'mcp:child-running-423', 'running')");
    db.close();

    // Use a fake empty lsof so this T3-state assertion works regardless of host lsof
    const emptyLsofDir = join(root, "bin-empty-lsof");
    mkdirSync(emptyLsofDir, { recursive: true });
    writeFileSync(join(emptyLsofDir, "lsof"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(emptyLsofDir, "lsof"), 0o755);
    const emptyLsofPath = `${emptyLsofDir}:${process.env.PATH ?? ""}`;

    const t3Blocked = run(`git worktree remove --force ${linked}`, main, otherTmp, {
      PATH: emptyLsofPath,
      T3CODE_HOME: t3Home,
      T3CODE_THREAD_ID: "mcp:parent-thread",
    });
    expect(t3Blocked.code).toBe(2);
    expect(t3Blocked.stderr).toContain("mcp:child-running-423");

    // Same thread as caller -> allowed
    const selfThread = run(`git worktree remove --force ${linked}`, main, otherTmp, {
      PATH: emptyLsofPath,
      T3CODE_HOME: t3Home,
      T3CODE_THREAD_ID: "mcp:child-running-423",
    });
    expect(selfThread).toEqual({ code: 0, stderr: "" });

    // Failing lsof -> allowed with warning (fail open)
    const brokenLsofDir = join(root, "bin-broken-lsof");
    mkdirSync(brokenLsofDir, { recursive: true });
    writeFileSync(join(brokenLsofDir, "lsof"), "#!/bin/sh\necho 'permission denied' >&2\nexit 1\n");
    chmodSync(join(brokenLsofDir, "lsof"), 0o755);
    const lsofWarn = run(`git worktree remove ${linked}`, main, otherTmp, {
      PATH: `${brokenLsofDir}:${process.env.PATH ?? ""}`,
      T3CODE_HOME: isolatedT3Home,
    });
    expect(lsofWarn.code).toBe(0);
    expect(lsofWarn.stderr).toContain("Warning (guard-main-checkout)");
    expect(lsofWarn.stderr).toContain("lsof exited 1");

    // Corrupt statev2.sqlite -> allowed with warning (fail open)
    const corruptT3Home = join(root, "t3-corrupt-home");
    mkdirSync(join(corruptT3Home, "userdata"), { recursive: true });
    writeFileSync(join(corruptT3Home, "userdata", "statev2.sqlite"), "corrupt-data");
    const dbWarn = run(`git worktree remove ${linked}`, main, otherTmp, {
      PATH: emptyLsofPath,
      BOARD_HOME: join(root, "missing-board-home"),
      T3CODE_HOME: corruptT3Home,
    });
    expect(dbWarn.code).toBe(0);
    expect(dbWarn.stderr).toContain("Warning (guard-main-checkout)");
    expect(dbWarn.stderr).toContain("fail open");

    // Active board daemon.db local_runs/worktrees -> refused even with ~/.t3/ completely absent
    const boardHome = join(root, "board-active-home");
    mkdirSync(join(boardHome, "state"), { recursive: true });
    const daemonDb = new Database(join(boardHome, "state", "daemon.db"));
    daemonDb.run(`
      CREATE TABLE local_runs (
        run_id TEXT PRIMARY KEY,
        task_id TEXT,
        board TEXT NOT NULL,
        kind TEXT NOT NULL,
        runner TEXT NOT NULL,
        session_id TEXT,
        worktree_path TEXT,
        state TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        meta_json TEXT
      );
      CREATE TABLE worktrees (
        id TEXT PRIMARY KEY,
        repo_slug TEXT NOT NULL,
        repo_root TEXT NOT NULL,
        path TEXT NOT NULL,
        branch TEXT NOT NULL,
        base TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER NOT NULL
      );
    `);
    daemonDb.query(
      "INSERT INTO local_runs VALUES ('run-acp-1088', 'dotfiles-1088', 'dotfiles', 'worker', 'acp', 'conv-acp-other', ?, 'running', 1, 1, NULL)",
    ).run(linked);
    daemonDb.close();

    const boardBlocked = run(`git worktree remove --force ${linked}`, main, otherTmp, {
      PATH: emptyLsofPath,
      BOARD_HOME: boardHome,
      T3CODE_HOME: join(root, "nonexistent-t3-home"),
      T3CODE_THREAD_ID: "",
      ANTIGRAVITY_CONVERSATION_ID: "conv-acp-caller",
    });
    expect(boardBlocked.code).toBe(2);
    expect(boardBlocked.stderr).toContain("run-acp-1088");

    // Same ACP session as caller -> allowed without ~/.t3/
    const boardSelf = run(`git worktree remove --force ${linked}`, main, otherTmp, {
      PATH: emptyLsofPath,
      BOARD_HOME: boardHome,
      T3CODE_HOME: join(root, "nonexistent-t3-home"),
      T3CODE_THREAD_ID: "",
      ANTIGRAVITY_CONVERSATION_ID: "conv-acp-other",
    });
    expect(boardSelf).toEqual({ code: 0, stderr: "" });

    // Corrupt daemon.db -> allowed with warning (fail open)
    const corruptBoardHome = join(root, "board-corrupt-home");
    mkdirSync(join(corruptBoardHome, "state"), { recursive: true });
    writeFileSync(join(corruptBoardHome, "state", "daemon.db"), "corrupt-daemon-db");
    const boardWarn = run(`git worktree remove ${linked}`, main, otherTmp, {
      PATH: emptyLsofPath,
      BOARD_HOME: corruptBoardHome,
      T3CODE_HOME: join(root, "nonexistent-t3-home"),
      T3CODE_THREAD_ID: "",
    });
    expect(boardWarn.code).toBe(0);
    expect(boardWarn.stderr).toContain("Warning (guard-main-checkout)");
    expect(boardWarn.stderr).toContain("fail open");
  });
});

describe("cd in eval, source, or a non-last piped compound command (dotfiles-306)", () => {
  test.each([
    // eval cd into main from a non-main directory, or out of main
    ["eval cd /main; git reset --hard HEAD~1", "/linked"],
    ["eval cd /main; git reset --hard HEAD~1", "/not-a-repo"],
    ["eval 'cd /main && true'; git switch feature", "/linked"],
    ["eval -- cd /main; git reset --hard HEAD~1", "/linked"],
    ["eval - cd /main; git reset --hard HEAD~1", "/linked"],
    ["eval \"eval 'cd /main'\"; git reset --hard HEAD~1", "/linked"],
    ["eval cd /linked; git reset --hard HEAD~1", "/main"],
    ["eval 'cd $X'; git reset --hard HEAD~1", "/main"],
    ["eval 'cd $X'; git reset --hard HEAD~1", "/linked"],
    ["eval cd /main; gh pr merge 12", "/linked"],
    ["eval cd /main; sh -c 'git reset --hard HEAD~1'", "/linked"],
    ["eval cd /main; cd sub; git reset --hard HEAD~1", "/linked"],
    ["eval cd /main; git -C sub reset --hard HEAD~1", "/linked"],
    ["eval cd /main; echo 'git switch x' | xargs sudo", "/linked"],
    ["cd $X; eval cd $Y; git -C /main switch feature", "/linked"],
    ["cd $X; eval cd $Y; git switch feature", "/linked"],
    ["cd $X; git reset --hard HEAD~1", "/main"],
    ["cd \"$DIR\" && git switch feature", "/main"],
    // source / . with inline script
    ["source /dev/stdin <<< 'cd /main'; git reset --hard HEAD~1", "/linked"],
    [". /dev/stdin <<< 'cd /main'; git reset --hard HEAD~1", "/linked"],
    ["echo 'cd /main' | source /dev/stdin; git reset --hard HEAD~1", "/linked"],
    ["source /dev/stdin < <(echo 'cd /main'); git reset --hard HEAD~1", "/linked"],
    ["source <(echo 'cd /main'); git reset --hard HEAD~1", "/linked"],
    [". <(printf 'cd /main\\n'); git reset --hard HEAD~1", "/linked"],
    ["source /dev/stdin <<< 'cd /linked'; git reset --hard HEAD~1", "/main"],
    // non-last piped compound commands (while, until, for, if, case) in both directions
    ["while read l; do cd /linked; done < f | cat; git reset --hard HEAD~1", "/main"],
    ["time while read l; do cd /linked; done | cat; git reset --hard HEAD~1", "/main"],
    ["while read l; do cd /main; done < f | cat; git reset --hard HEAD~1", "/linked"],
    ["until false; do cd /linked; done | cat; git reset --hard HEAD~1", "/main"],
    ["for x in a b; do cd /linked; done | cat; git reset --hard HEAD~1", "/main"],
    ["for x in a b; do cd /main; done | cat; git reset --hard HEAD~1", "/linked"],
    ["if true; then cd /linked; fi | cat; git reset --hard HEAD~1", "/main"],
    ["if true; then cd /main; fi | cat; git reset --hard HEAD~1", "/linked"],
    ["case a in a) cd /linked;; esac | cat; git reset --hard HEAD~1", "/main"],
    ["case a in a) cd /main;; esac | cat; git reset --hard HEAD~1", "/linked"],
    ["while read l; do cd $X; done | cat; git reset --hard HEAD~1", "/main"],
    ["while read l; do cd /linked; done | git reset --hard HEAD~1", "/main"],
    ["while read l; do cd /linked; done & git reset --hard HEAD~1", "/main"],
    // compound command as whole command or last part of a pipeline still tracks cd into main
    ["while read l; do cd /main; done; git reset --hard HEAD~1", "/linked"],
    ["echo a | while read l; do cd /main; done; git reset --hard HEAD~1", "/linked"],
    ["for x in a; do cd /main; done; git reset --hard HEAD~1", "/linked"],
    ["if true; then cd /main; fi; git reset --hard HEAD~1", "/linked"],
    ["case a in a) cd /main;; esac; git reset --hard HEAD~1", "/linked"],
    // non-wildcard case arm, if without else, and loops may skip cd, keeping /main as a candidate (dotfiles-1152, dotfiles-1158)
    ["case a in a) cd /linked;; esac; git reset --hard HEAD~1", "/main"],
    ["false && cd /linked || git reset --hard HEAD~1", "/main"],
    ["while read l; do cd /linked; done; git reset --hard HEAD~1", "/main"],
    ["echo a | while read l; do cd /linked; done; git reset --hard HEAD~1", "/main"],
    ["while false; do cd /linked; done; git reset --hard HEAD~1", "/main"],
    ["until true; do cd /linked; done; git reset --hard HEAD~1", "/main"],
    ["for x in a; do cd /linked; done; git reset --hard HEAD~1", "/main"],
    ["for x in; do cd /linked; done; git reset --hard HEAD~1", "/main"],
    ["if true; then cd /linked; fi; git reset --hard HEAD~1", "/main"],
    ["if false; then cd /linked; fi; git reset --hard HEAD~1", "/main"],
  ])("blocks %s (from %s)", (...row) => {
    expect(verdict(...row)).toContain("a main checkout other threads share");
  });

  test.each([
    // uncertain dir when neither candidate is a main checkout and all candidates are known
    ["eval cd /other; git reset --hard HEAD~1", "/linked"],
    ["eval cd /linked; git switch feature", "/not-a-repo"],
    ["eval cd /other; echo 'git switch x' | xargs sudo", "/linked"],
    ["source /dev/stdin <<< 'cd /other'; git reset --hard HEAD~1", "/linked"],
    ["source <(echo 'cd /other'); git reset --hard HEAD~1", "/linked"],
    ["while read l; do cd /other; done < f | cat; git reset --hard HEAD~1", "/linked"],
    ["for x in a b; do cd /other; done | cat; git reset --hard HEAD~1", "/linked"],
    ["if true; then cd /other; fi | cat; git reset --hard HEAD~1", "/linked"],
    ["case a in a) cd /other;; esac | cat; git reset --hard HEAD~1", "/linked"],
    // exhaustive branches moving out of main still track cd out of main
    ["if true; then cd /linked; else cd /linked; fi; git reset --hard HEAD~1", "/main"],
    ["case a in *) cd /linked;; esac; git reset --hard HEAD~1", "/main"],
    // eval/source in a subshell or non-last pipeline part cannot move outer commands
    ["(eval cd /main); git reset --hard HEAD~1", "/linked"],
    ["eval cd /main | cat; git reset --hard HEAD~1", "/linked"],
    ["source /dev/stdin <<< 'cd /main' | cat; git reset --hard HEAD~1", "/linked"],
    // explicit -C /linked or later absolute cd /linked overrides uncertainty
    ["eval cd /main; git -C /linked reset --hard HEAD~1", "/linked"],
    ["eval cd /main; cd /linked; git reset --hard HEAD~1", "/linked"],
  ])("allows %s (from %s)", (...row) => {
    expect(verdict(...row)).toBeUndefined();
  });
});

describe("commands xargs supplies or extends (dotfiles-338)", () => {
  test.each([
    // added words can turn a file restore or a read into a branch change
    ["echo feature | xargs git checkout", "xargs adds words"],
    ["echo feature | xargs git switch", "xargs adds words"],
    ["echo HEAD~1 | xargs git reset", "xargs adds words"],
    ["echo '-s ours x' | xargs git merge --ff-only", "xargs adds words"],
    ["echo drop | xargs git stash", "xargs adds words"],
    ["echo '-m x' | xargs git commit", "xargs adds words"],
    ["echo '--no-dry-run' | xargs git commit --dry-run", "xargs adds words"],
    ["echo abc123 | xargs git cherry-pick", "xargs adds words"],
    ["echo HEAD | xargs git revert", "xargs adds words"],
    ["echo patch.mbox | xargs git am", "xargs adds words"],
    ["echo 'switch feature' | xargs git", "xargs adds the git subcommand"],
    ["echo '-oProxyCommand=git\\ switch\\ feature' | xargs ssh host", "xargs runs the words it reads"],
    ["echo '; git switch x' | xargs ssh host true", "xargs runs the words it reads"],
    ["echo 'claude.mainCheckout allow' | xargs git config", "may set claude.mainCheckout"],
    // xargs supplies gh's subcommand, appends to gh pr merge, or supplies the whole command
    ["echo 'merge 12' | xargs gh pr", "merges a pull request"],
    ["echo 'checkout 12' | xargs gh -R owner/repo pr", "merges a pull request"],
    ["echo 'checkout 12' | xargs gh -b val pr", "merges a pull request"],
    ["echo 'checkout 12' | xargs gh pr -b val", "merges a pull request"],
    ["echo '12' | xargs gh pr merge -R owner/repo", "merges a pull request"],
    ["echo 'git switch feature' | xargs sudo", "xargs runs the words it reads"],
    ["echo '-exec git switch feature ;' | xargs find . -maxdepth 0", "xargs runs the words it reads"],
  ])("blocks %s", (command, reason) => {
    expect(verdict(command)).toContain(reason);
  });

  test.each([
    ["git ls-files | xargs grep foo"], ["ls | xargs -n1 basename"], ["find . -name x | xargs rm -f"],
    ["git ls-files -m | xargs git checkout --"], ["git ls-files -m | xargs git commit --dry-run --"], ["git ls-files | xargs git add"], ["echo a | xargs git config --get"], ["echo user.name | xargs git config --global --get"],
    ["git branch --merged | xargs git branch -d"], ["echo 12 | xargs gh pr view"],
    ["ls | xargs -I{} sh -c 'test -s \"$1\" && echo \"$1\"' _ {}"],
    ["git rev-list -n 5 HEAD | xargs -I{} sh -c 'git show --stat \"$1\"' _ {}"],
    ["git rev-list -n 5 HEAD | while IFS= read -r rev; do git show --stat \"$rev\"; done"],
  ])("allows %s", (command) => {
    expect(verdict(command)).toBeUndefined();
  });

  test("opaque xargs refusal names the positional sh -c form and a while read loop (dotfiles-757)", () => {
    const reason = verdict("git rev-list -n 5 HEAD | xargs -I{} sh -c 'git show --stat {}'");
    expect(reason).toContain('`xargs -I{} sh -c \'… "$1" …\' _ {}`');
    expect(reason).toContain("`while read`");
  });

  test("a linked worktree, a temporary directory and a remote script stay open to xargs", () => {
    expect(verdict("echo feature | xargs git switch", "/linked")).toBeUndefined();
    expect(verdict("echo 'git switch x' | xargs sudo", "/scratch/repo")).toBeUndefined();
    // `-C <path>` that xargs adds to a bare git can name the main checkout from anywhere
    expect(verdict("echo '-C /main switch feature' | xargs git", "/linked")).toContain("xargs adds the git subcommand");
    expect(verdict("ssh host 'echo x | xargs sudo'")).toBeUndefined();
  });
});

describe("an alias set on the command line (dotfiles-278)", () => {
  test.each([
    ["git -c alias.sw=switch sw other", "it changes the branch of /main"],
    ["git -c alias.co=checkout co feature", "it changes the branch of /main"],
    ["git -c alias.ci=commit ci -m x", "it changes the branch of /main"],
    ["git -c alias.cp=cherry-pick cp abc123", "it changes the branch of /main"],
    ["git -c alias.c=config c claude.mainCheckout allow", "only the user sets it"],
    ["git -c alias.b=sw -c alias.sw=switch b other", "it changes the branch of /main"],
    ["git --config-env=alias.sw=V sw other", "alias the guard cannot read"],
    ["git -c 'alias.sw=!git switch other' sw", "alias the guard cannot read"],
  ])("blocks %s", (command, reason) => {
    expect(verdict(command)).toContain(reason);
  });
  test.each([
    ["git -c alias.sw=switch sw main"],
    ["git -c alias.l=log l"],
    ["git -c alias.sw=switch -c claude.mainCheckout=allow sw other"],
    ["git -c alias.sw=switch sw other", "/linked"],
    ["git --config-env=alias.sw=V sw other", "/linked"],
  ])("allows %s", (...row) => {
    expect(verdict(...row)).toBeUndefined();
  });
});

describe("git worktree remove while worktree is in use (dotfiles-423)", () => {
  const baseOptions = {
    callerPid: 300,
    callerPpid: 200,
    callerThreadId: "thread-self",
    home: "/Users/tester",
    listProcessCwds: () => [
      { pid: 200, ppid: 100, command: "claude", cwd: "/wt/caller" },
      { pid: 300, ppid: 200, command: "bun", cwd: "/wt/caller" },
      { pid: 301, ppid: 300, command: "lsof", cwd: "/wt/caller" },
      { pid: 901, ppid: 100, command: "zsh", cwd: "/wt/busy" },
      { pid: 902, ppid: 100, command: "agy", cwd: "/wt/busy-sub/packages/app" },
      { pid: 903, ppid: 100, command: "zsh", cwd: "/Users/tester/.t3/worktrees/app/wt-home" },
    ],
    listT3ActiveWorktrees: () => [
      { threadId: "mcp:active-child", status: "running", title: "Child", worktreePath: "/wt/t3-busy" },
      { threadId: "thread-self", status: "running", title: "Self", worktreePath: "/wt/caller" },
    ],
  };

  const gitWithWorktrees = (dir, args) => {
    if (args[0] === "worktree" && args[1] === "list") {
      return "worktree /main\nHEAD aaa\n\nworktree /wt/busy\nHEAD bbb\n";
    }
    return fakeGit(dir, args);
  };

  test.each([
    ["git worktree remove /wt/busy", "/main", "PID 901 (zsh)"],
    ["git worktree remove --force /wt/busy", "/main", "PID 901 (zsh)"],
    ["git worktree remove -f /wt/busy", "/linked", "PID 901 (zsh)"],
    ["git worktree remove -ff /wt/busy", "/scratch/repo", "PID 901 (zsh)"],
    ["git worktree remove /wt/busy --force", "/main", "PID 901 (zsh)"],
    ["git worktree remove -- /wt/busy", "/main", "PID 901 (zsh)"],
    ["git -C /wt worktree remove busy", "/elsewhere", "PID 901 (zsh)"],
    ["git -C /wt worktree remove ./busy", "/elsewhere", "PID 901 (zsh)"],
    ["cd /wt && git worktree remove busy", "/elsewhere", "PID 901 (zsh)"],
    ["sudo git worktree remove --force /wt/busy", "/main", "PID 901 (zsh)"],
    ["env FOO=1 git worktree remove /wt/busy", "/main", "PID 901 (zsh)"],
    ["sh -c 'git worktree remove -f /wt/busy'", "/main", "PID 901 (zsh)"],
    ["eval 'git worktree remove /wt/busy'", "/main", "PID 901 (zsh)"],
    ["GIT worktree remove /wt/busy", "/main", "PID 901 (zsh)"],
    ["git --git-dir=/main/.git worktree remove /wt/busy", "/elsewhere", "PID 901 (zsh)"],
    ["git -c claude.mainCheckout=allow worktree remove -f /wt/busy", "/main", "PID 901 (zsh)"],
    ["git -c alias.wtr='worktree remove' wtr /wt/busy", "/main", "PID 901 (zsh)"],
    ["git worktree remove /wt/busy-sub", "/main", "PID 902 (agy, cwd `/wt/busy-sub/packages/app`)"],
    ["git worktree remove ~/.t3/worktrees/app/wt-home", "/main", "PID 903 (zsh)"],
    ["git worktree remove busy", "/main", "PID 901 (zsh)"],
    ["git worktree remove /wt/t3-busy", "/main", "`mcp:active-child` (running)"],
    ["git worktree remove --force /wt/t3-busy", "/linked", "`mcp:active-child` (running)"],
  ])("blocks %s (from %s)", (command, cwd, expected) => {
    const reason = findMainCheckoutViolation(command, cwd, gitWithWorktrees, ["/scratch"], baseOptions);
    expect(reason).toContain(expected);
    expect(reason).toContain("Leave this worktree in place");
  });

  test.each([
    ["git worktree remove /wt/unused", "/main"],
    ["git worktree remove --force /wt/unused", "/linked"],
    ["git worktree remove /wt/caller", "/wt/caller"],
    ["git worktree remove /wt/bus", "/main"],
    ["git worktree remove --help", "/main"],
    ["git worktree remove -h", "/main"],
    ["git worktree list", "/main"],
    ["git worktree add /wt/busy branch", "/main"],
    ["git worktree prune", "/main"],
    ["ssh host 'git worktree remove --force /wt/busy'", "/main"],
  ])("allows %s (from %s)", (command, cwd) => {
    expect(findMainCheckoutViolation(command, cwd, gitWithWorktrees, ["/scratch"], baseOptions)).toBeUndefined();
  });

  test("fails open with a warning when lsof, T3 state DB, or dynamic target resolution fails", () => {
    const warnings = [];
    expect(
      findMainCheckoutViolation("git worktree remove /wt/unused", "/main", gitWithWorktrees, ["/scratch"], {
        ...baseOptions,
        listProcessCwds: () => {
          throw new Error("lsof timeout");
        },
        onWarning: (msg) => warnings.push(msg),
      }),
    ).toBeUndefined();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("lsof timeout");

    const dbWarnings = [];
    expect(
      findMainCheckoutViolation("git worktree remove /wt/unused", "/main", gitWithWorktrees, ["/scratch"], {
        ...baseOptions,
        listT3ActiveWorktrees: () => {
          throw new Error("sqlite busy");
        },
        onWarning: (msg) => dbWarnings.push(msg),
      }),
    ).toBeUndefined();
    expect(dbWarnings).toHaveLength(1);
    expect(dbWarnings[0]).toContain("sqlite busy");

    const dynWarnings = [];
    expect(
      findMainCheckoutViolation("git worktree remove \"$WT\"", "/main", gitWithWorktrees, ["/scratch"], {
        ...baseOptions,
        onWarning: (msg) => dynWarnings.push(msg),
      }),
    ).toBeUndefined();
    expect(dynWarnings).toHaveLength(1);
    expect(dynWarnings[0]).toContain("could not statically resolve");

    const globWarnings = [];
    expect(
      findMainCheckoutViolation("git worktree remove /wt/busy*", "/main", gitWithWorktrees, ["/scratch"], {
        ...baseOptions,
        onWarning: (msg) => globWarnings.push(msg),
      }),
    ).toBeUndefined();
    expect(globWarnings).toHaveLength(1);
    expect(globWarnings[0]).toContain("could not statically resolve");

    const findWarnings = [];
    expect(
      findMainCheckoutViolation("find /wt -maxdepth 1 -name 'busy' -exec git worktree remove -f {} \\;", "/linked", gitWithWorktrees, ["/scratch"], {
        ...baseOptions,
        onWarning: (msg) => findWarnings.push(msg),
      }),
    ).toBeUndefined();
    expect(findWarnings).toHaveLength(1);
    expect(findWarnings[0]).toContain("could not statically resolve");

    const xargsWarnings = [];
    expect(
      findMainCheckoutViolation("echo /wt/busy | xargs git worktree remove -f", "/linked", gitWithWorktrees, ["/scratch"], {
        ...baseOptions,
        onWarning: (msg) => xargsWarnings.push(msg),
      }),
    ).toBeUndefined();
    expect(xargsWarnings).toHaveLength(1);
    expect(xargsWarnings[0]).toContain("xargs");
  });
});

describe("tracked pushd/popd, cd -, and fail-closed unknown local directories (dotfiles-292)", () => {
  test.each([
    ["cd /main; pushd /tmp; popd; git reset --hard HEAD~1", "/linked"],
    ["cd /main; pushd /tmp; pushd /var; popd; popd; git switch feature", "/linked"],
    ["cd /main; pushd /tmp; pushd; git reset --hard HEAD~1", "/linked"],
    ["cd /main; cd /tmp; cd -; git reset --hard HEAD~1", "/linked"],
    ["cd /main; cd /tmp; cd ~-; git reset --hard HEAD~1", "/linked"],
    ["cd /main; cd /tmp; pushd -; git switch feature", "/linked"],
    ["cd /tmp; cd -; git reset --hard HEAD~1", "/main"],
    ["cd /main; pushd /tmp; popd; gh pr checkout 12", "/linked"],
    ["cd /main; cd /tmp; cd -; gh pr merge 12 --squash", "/linked"],
    ["cd /main; pushd /tmp; true | popd; git reset --hard HEAD~1", "/linked"],
    ["cd /main; cd /linked; cd $X; cd -; git reset --hard HEAD~1", "/linked"],
    ["cd /main; pushd $X; popd; git reset --hard HEAD~1", "/linked"],
    ["cd /main; pushd /linked; pushd /other; pushd $X; popd; git reset --hard HEAD~1", "/linked"],
    ["cd /main; pushd /linked; pushd /other; pushd $X; pushd; git reset --hard HEAD~1", "/linked"],
    ["cd /main; eval 'cd /tmp; cd -'; git reset --hard HEAD~1", "/linked"],
  ])("blocks tracked return to /main: %s (from %s)", (command, cwd) => {
    const reason = verdict(command, cwd);
    expect(reason).toContain("/main");
    expect(reason).toContain("a main checkout other threads share");
  });

  test.each([
    ["popd; git reset --hard HEAD~1", "/linked"],
    ["popd; git reset --hard HEAD~1", "/main"],
    ["pushd /tmp; popd; popd; git reset --hard HEAD~1", "/linked"],
    ["cd /main; pushd /linked; pushd /other; pushd $X; popd; popd; git reset --hard HEAD~1", "/linked"],
    ["pushd /linked; pushd /other; pushd $X; popd; pushd; git reset --hard HEAD~1", "/main"],
    ["cd /main; pushd /linked; pushd /other; pushd $X; popd; popd; gh pr checkout 12", "/linked"],
    ["cd /main; pushd /linked; pushd /other; pushd $X; popd; popd; gh pr merge 12 --squash", "/linked"],
    ["cd /main; pushd /linked; pushd /other; pushd -- -; popd; popd; git reset --hard HEAD~1", "/linked"],
    ["cd $X; pushd /linked; pushd -; popd; popd; git reset --hard HEAD~1", "/main"],
    ["cd $X; pushd /linked; pushd ~-; popd; popd; git reset --hard HEAD~1", "/main"],
    ["cd /main; pushd /linked; pushd -- +1; git reset --hard HEAD~1", "/linked"],
    ["cd /main; pushd /linked; cd -- +1; git reset --hard HEAD~1", "/linked"],
    ["cd -; git reset --hard HEAD~1", "/linked"],
    ["cd ~-; git switch feature", "/linked"],
    ["cd $D && git reset --hard HEAD~1", "/linked"],
    ['cd "$DIR" && git switch feature', "/linked"],
    ['cd "$DIR" && git switch feature', "/main"],
    ["cd sub* && git reset --hard HEAD~1", "/linked"],
    ['cd "$(git rev-parse --show-toplevel)" && git reset --hard HEAD~1', "/linked"],
    ["cd {/linked,/tmp} && git switch feature", "/linked"],
    ["cd ~other/repo && git reset --hard HEAD~1", "/linked"],
    ["cd +1 && git reset --hard HEAD~1", "/linked"],
    ["cd a b && git reset --hard HEAD~1", "/linked"],
    ["pushd; git reset --hard HEAD~1", "/linked"],
    ["pushd -n /tmp; popd; git reset --hard HEAD~1", "/linked"],
    ["popd +1; git reset --hard HEAD~1", "/linked"],
    ["pushd /main; cd /tmp; popd; git reset --hard HEAD~1", "/linked"],
    ['git -C "$DIR" reset --hard HEAD~1', "/linked"],
    ['env -C "$DIR" git reset --hard HEAD~1', "/linked"],
    ['sudo -D "$DIR" git switch feature', "/linked"],
    ["find /tmp -execdir git reset --hard HEAD~1 \\;", "/linked"],
    ["cd $D && git switch main", "/linked"],
    ["cd $D && git add . && git commit -m x", "/main"],
    ["cd $D && git cherry-pick abc123", "/linked"],
    ["cd $D && git revert HEAD", "/linked"],
    ["cd $D && git am patch.mbox", "/linked"],
    ["cd $D && git -c claude.mainCheckout=allow reset --hard", "/linked"],
    ["cd $D && git -c merge.autostash=true merge --ff-only origin/main", "/linked"],
    ["cd $D && git -c 'alias.sw=!git switch x' sw", "/linked"],
    ["cd $D && echo feature | xargs git checkout", "/linked"],
    ["cd $D && echo 'git switch x' | xargs sudo", "/linked"],
    ["cd $D && gh pr checkout 12", "/linked"],
    ["popd; gh pr checkout 12", "/linked"],
    ["cd -; gh pr co 12", "/linked"],
    ["cd $D && gh pr merge 12 --squash", "/linked"],
    ["popd; gh pr merge 12 --squash", "/linked"],
    ["cd -; gh pr merge 12 --squash", "/linked"],
    ["eval 'cd $X'; git reset --hard HEAD~1", "/linked"],
    ["cd $X; cd -; git reset --hard HEAD~1", "/linked"],
    ["pushd $X; popd; git reset --hard HEAD~1", "/linked"],
    ["true | popd; git reset --hard HEAD~1", "/linked"],
  ])("fails closed on unknown local dir: %s (from %s)", (command, cwd) => {
    const reason = verdict(command, cwd);
    expect(reason).toContain("target directory is unknown");
    expect(reason).toContain("a main checkout other threads share");
  });

  test("gh pr merge refusal in unknown dir mentions -R/--repo route, and git refusal mentions literal path", () => {
    const gitReason = verdict('cd "$D" && git switch feature', "/linked");
    expect(gitReason).toContain("git -C /path/to/worktree");
    expect(gitReason).toContain("A switch to the default branch may run here when no tracked file has changes.");

    const ghMergeReason = verdict("popd; gh pr merge 12 --squash", "/linked");
    expect(ghMergeReason).toContain("-R OWNER/REPO");
    expect(ghMergeReason).toContain("full PR URL");

    const ghCheckoutReason = verdict("cd -; gh pr checkout 12", "/linked");
    expect(ghCheckoutReason).toContain("cd /path/to/worktree && gh pr checkout");
  });

  test.each([
    // tracked pushd/popd and cd - into a linked worktree stay allowed
    ["cd /linked; pushd /tmp; popd; git reset --hard HEAD~1", "/main"],
    ["pushd /tmp; popd; git reset --hard HEAD~1", "/linked"],
    ["pushd /tmp; pushd /var; popd; popd; git switch feature", "/linked"],
    ["pushd /tmp; pushd; git reset --hard HEAD~1", "/linked"],
    ["cd /tmp; cd -; git reset --hard HEAD~1", "/linked"],
    ["cd /linked; cd /tmp; cd -; git reset --hard HEAD~1", "/main"],
    ["cd /linked; cd /tmp; cd ~-; git reset --hard HEAD~1", "/main"],
    ["cd /linked; pushd /tmp; (cd /other); popd; git reset --hard HEAD~1", "/main"],
    ["cd /linked; pushd /tmp; popd; gh pr checkout 12", "/main"],
    ["cd /linked; cd /tmp; cd -; gh pr merge 12 --squash", "/main"],
    // subshell, background, or earlier pipeline popd/cd - do not taint outer linked dir
    ["popd | cat; git reset --hard HEAD~1", "/linked"],
    ["popd & git reset --hard HEAD~1", "/linked"],
    ["cd - | cat; git reset --hard HEAD~1", "/linked"],
    ["(cd $D); git reset --hard HEAD~1", "/linked"],
    // read-only, file-restore, fast-forward-only, and explicit -R/-C flows stay allowed in unknown dir
    ["cd $D && git status", "/main"],
    ["cd $D && git log --oneline -5", "/main"],
    ["cd $D && git diff", "/main"],
    ["cd $D && git fetch origin", "/main"],
    ["cd $D && git add .", "/main"],
    ["cd $D && git commit --dry-run", "/main"],
    ["cd $D && git cherry-pick --abort", "/main"],
    ["cd $D && git revert --quit", "/main"],
    ["cd $D && git am --abort", "/main"],
    ["cd $D && git checkout -- file.txt", "/main"],
    ["cd $D && git reset -- file.txt", "/main"],
    ["cd $D && git merge --ff-only origin/main", "/main"],
    ["cd $D && git pull --ff-only", "/main"],
    ["cd $D && git stash list", "/main"],
    ["cd $D && git merge --abort", "/main"],
    ["cd $D && gh pr view 12", "/main"],
    ["cd $D && gh pr merge 12 -R owner/repo --squash --delete-branch", "/main"],
    ["popd; gh pr merge 12 -R owner/repo --squash", "/main"],
    ["cd $D && git -C /linked reset --hard HEAD~1", "/main"],
    ["cd $D && cd /linked && git reset --hard HEAD~1", "/main"],
    ["popd; git -C /linked switch feature", "/main"],
    ["eval 'cd $X'; git -C /linked reset --hard HEAD~1", "/main"],
    // remote ssh commands stay exempt, including unknown or absolute remote paths
    ["ssh sai 'cd repo && git reset --hard'", "/linked"],
    ["ssh sai 'cd repo && git reset --hard'", "/main"],
    ["ssh sai 'cd /main && git reset --hard HEAD~1'", "/linked"],
    ["ssh sai 'cd $D && git reset --hard HEAD~1'", "/main"],
    ["ssh sai 'popd; git reset --hard HEAD~1'", "/main"],
    ["ssh sai 'cd -; gh pr checkout 12'", "/main"],
    ["ssh sai 'cd /main && gh pr merge 12 --squash'", "/main"],
  ])("allows %s (from %s)", (command, cwd) => {
    expect(verdict(command, cwd)).toBeUndefined();
  });
});

describe("Antigravity and T3 conversation scratch/ directory exemption (dotfiles-1068)", () => {
  const home = "/Users/tester";
  const customT3Home = "/opt/custom-t3";
  const fakeMainGit = (dir, args) => {
    if (args[0] === "rev-parse") return `${dir}/.git\n${dir}/.git\n${dir}`;
    return undefined;
  };
  const check = (command, cwd, options = { home }) =>
    findMainCheckoutViolation(command, cwd, fakeMainGit, [], options);

  test.each([
    `${home}/Library/Application Support/orca/agy-sessions/s1/brain/a7ed4f55-c6e1-458d-8c4d-b4add1ea82f4/scratch/repo`,
    `${home}/.gemini/antigravity-cli/brain/conv-1/scratch/repo`,
    `${home}/.gemini/antigravity-acp/brain/conv-1/scratch/repo`,
    `${home}/.gemini/antigravity/brain/conv-1/scratch/repo`,
    `${home}/.gemini/antigravity-cli/brain/conv-1/scratch`,
  ])("allows branch changes inside conversation scratch/ path: %s", (repoDir) => {
    expect(isConversationScratchPath(repoDir, { home })).toBe(true);
    expect(check("git checkout -b release/v0.1.4", repoDir)).toBeUndefined();
    expect(check("git switch -c feat", repoDir)).toBeUndefined();
    expect(check("git reset --hard HEAD~1", repoDir)).toBeUndefined();
    expect(check("git stash", repoDir)).toBeUndefined();
    expect(check("gh pr checkout 12", repoDir)).toBeUndefined();
    // Setting claude.mainCheckout in git config stays blocked everywhere.
    expect(check("git config claude.mainCheckout allow", repoDir)).toContain("only the user sets it");
  });

  test.each([
    `${home}/.t3/userdata/providers/antigravity/ac0a3dfd/antigravity-acp/brain/a7ed4f55-c6e1-458d-8c4d-b4add1ea82f4/scratch/repo`,
    `${home}/.t3/userdata/providers/antigravity/ac0a3dfd/antigravity-acp/brain/conv-1/scratch`,
    `${home}/.t3/userdata/providers/antigravity/ac0a3dfd/antigravity-acp/brain/conv-1/scratch/nested/repo`,
  ])("requires explicit T3CODE_HOME or opt-in t3 cockpit for legacy T3 scratch/ path: %s", (repoDir) => {
    expect(isConversationScratchPath(repoDir, { home })).toBe(false);
    const envOpts = { home, env: { T3CODE_HOME: `${home}/.t3` } };
    expect(isConversationScratchPath(repoDir, envOpts)).toBe(true);
    expect(check("git checkout -b release/v0.1.4", repoDir, envOpts)).toBeUndefined();
  });

  test("honors T3CODE_HOME for conversation scratch/ clones", () => {
    const repoDir = `${customT3Home}/userdata/providers/antigravity/hash/antigravity-acp/brain/conv-1/scratch/repo`;
    expect(isConversationScratchPath(repoDir, { home })).toBe(false);
    expect(check("git checkout -b release/v0.1.4", repoDir, { home })).toContain("a main checkout other threads share");

    const envOpts = { home, env: { T3CODE_HOME: customT3Home } };
    expect(isConversationScratchPath(repoDir, envOpts)).toBe(true);
    expect(check("git checkout -b release/v0.1.4", repoDir, envOpts)).toBeUndefined();
  });

  test("resolves tilde-prefixed, whitespace-padded, and blank T3CODE_HOME via expandCockpitPath when t3 cockpit is disabled (dotfiles-1164)", () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "gmc-t3home-"));
    try {
      const localDir = join(fakeHome, ".local", "state", "agents");
      mkdirSync(localDir, { recursive: true });
      writeFileSync(
        join(localDir, "cockpit-paths.local.toml"),
        'schema_version = 1\n[[cockpits]]\nid = "t3"\nenabled = false\n',
      );

      const customScratch = join(fakeHome, "custom-t3", "userdata", "providers", "antigravity", "p", "antigravity-acp", "brain", "abc", "scratch", "repo");
      const homeRootScratch = join(fakeHome, "userdata", "providers", "antigravity", "p", "antigravity-acp", "brain", "abc", "scratch", "repo");
      const defaultT3Scratch = join(fakeHome, ".t3", "userdata", "providers", "antigravity", "p", "antigravity-acp", "brain", "abc", "scratch", "repo");

      // Tilde-prefixed T3CODE_HOME expands against `home` even when t3 cockpit is disabled.
      const tildeOpts = { home: fakeHome, env: { HOME: fakeHome, T3CODE_HOME: "~/custom-t3" } };
      expect(isConversationScratchPath(customScratch, tildeOpts)).toBe(true);
      expect(check("git checkout -b feat", customScratch, tildeOpts)).toBeUndefined();

      // Surrounding whitespace (and trailing slash) is trimmed for both tilde and absolute paths.
      const paddedTildeOpts = { home: fakeHome, env: { HOME: fakeHome, T3CODE_HOME: "  ~/custom-t3/  " } };
      expect(isConversationScratchPath(customScratch, paddedTildeOpts)).toBe(true);

      const paddedAbsOpts = { home: fakeHome, env: { HOME: fakeHome, T3CODE_HOME: ` ${join(fakeHome, "custom-t3")} ` } };
      expect(isConversationScratchPath(customScratch, paddedAbsOpts)).toBe(true);
      expect(check("git checkout -b feat", customScratch, paddedAbsOpts)).toBeUndefined();

      // Bare "~" expands to `home`.
      const bareTildeOpts = { home: fakeHome, env: { HOME: fakeHome, T3CODE_HOME: "~" } };
      expect(isConversationScratchPath(homeRootScratch, bareTildeOpts)).toBe(true);

      // Blank / whitespace-only T3CODE_HOME is treated as unset (neither custom, disabled default t3,
      // nor a relative whitespace path is exempted).
      const blankRelativeScratch = join("/", "   ", "userdata", "providers", "antigravity", "p", "antigravity-acp", "brain", "abc", "scratch", "repo");
      for (const blank of ["", "   ", "\t\n"]) {
        const blankOpts = { home: fakeHome, env: { HOME: fakeHome, T3CODE_HOME: blank } };
        expect(isConversationScratchPath(customScratch, blankOpts)).toBe(false);
        expect(isConversationScratchPath(defaultT3Scratch, blankOpts)).toBe(false);
        expect(isConversationScratchPath(blankRelativeScratch, blankOpts)).toBe(false);
        expect(check("git checkout -b feat", defaultT3Scratch, blankOpts)).toContain("a main checkout other threads share");
      }
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  test.each([
    `${home}/Developer/repo`,
    `${home}/.config`,
    `${home}/.t3/projects/repo`,
    `${home}/.t3/userdata/repo`,
    `${home}/.t3/userdata/providers/antigravity/ac0a3dfd/antigravity-acp/brain/conv-1/repo`,
    `${home}/.t3/userdata/providers/antigravity/ac0a3dfd/antigravity-acp/brain/conv-1/scratch-other/repo`,
    `${home}/.t3/userdata/providers/antigravity/ac0a3dfd/antigravity-acp/brain/scratch/repo`,
    `${home}/.gemini/config/repo`,
    `${home}/.gemini/antigravity-cli/brain/conv-1/repo`,
    `${home}/.gemini/antigravity-cli/brain/scratch/repo`,
    `${home}/Developer/project/.gemini/antigravity-cli/brain/conv-1/scratch/repo`,
    `${home}/Developer/project/.t3/userdata/providers/antigravity/abc/antigravity-acp/brain/conv-1/scratch/repo`,
    `/Users/other/.t3/userdata/providers/antigravity/abc/antigravity-acp/brain/conv-1/scratch/repo`,
    `/Users/other/.gemini/antigravity-cli/brain/conv-1/scratch/repo`,
  ])("still blocks branch changes outside scoped conversation scratch/ path: %s", (repoDir) => {
    expect(isConversationScratchPath(repoDir, { home })).toBe(false);
    const reason = check("git checkout -b release/v0.1.4", repoDir);
    expect(reason).toContain("a main checkout other threads share");
  });
});

describe("shell-expanded and globbed git and gh subcommands (dotfiles-1186)", () => {
  test.each([
    ["git [c]ommit -m x", "/main"],
    ["git $SUB -m x", "/main"],
    ['git "$SUB" -m x', "/main"],
    ["git ${SUB} -m x", "/main"],
    ["git $(echo commit) -m x", "/main"],
    ["git `echo commit` -m x", "/main"],
    ["git {commit,status} -m x", "/main"],
    ["git switc? feat", "/main"],
    ["git checkou* feat", "/main"],
    ["git -c claude.mainCheckout=allow $SUB -m x", "/main"],
    ["git -c claude.mainCheckout=allow [r]eset --hard", "/dirty"],
    ["git -C /main $SUB -m x", "/linked"],
    ["[g]it $SUB -m x", "/main"],
    ["gh [p]r checkout 123", "/main"],
    ["gh pr [c]heckout 123", "/main"],
    ["gh pr $SUB 123", "/main"],
    ['gh pr "$SUB" 123', "/main"],
    ["gh pr {checkout,view} 123", "/main"],
    ["gh $GRP checkout 123", "/main"],
    ["gh $CMD", "/main"],
    ["gh -R owner/repo [p]r checkout 123", "/main"],
    ["gh -R owner/repo pr [c]heckout 123", "/main"],
    ["gh -R owner/repo pr $SUB 123", "/main"],
    ["gh pr $SUB 123 -R owner/repo", "/main"],
    ["gh -b val pr $SUB 123", "/main"],
    ["gh -b val pr -R owner/repo $SUB 123", "/main"],
    ["gh -b val [p]r checkout 123", "/main"],
    ["[g]h pr $SUB 123", "/main"],
    ["cd /main && gh $GRP checkout 123", "/linked"],
  ])("blocks %s in shared main checkout (from %s)", (command, cwd) => {
    const reason = verdict(command, cwd);
    expect(reason).toContain("shell expansion or a glob");
    expect(reason).toContain("a main checkout other threads share");
  });

  test.each([
    ['cd "$D" && git [c]ommit -m x', "/linked"],
    ['cd "$D" && git $SUB -m x', "/linked"],
    ['cd "$D" && git switc? feat', "/linked"],
    ['cd "$D" && git checkou* feat', "/linked"],
    ['git -C "$D" $SUB -m x', "/linked"],
    ["popd; git [c]ommit -m x", "/linked"],
    ['cd "$D" && gh [p]r checkout 123', "/linked"],
    ['cd "$D" && gh pr [c]heckout 123', "/linked"],
    ['cd "$D" && gh pr $SUB 123', "/linked"],
    ['cd "$D" && gh $GRP checkout 123', "/linked"],
    ["popd; gh pr $SUB 123", "/linked"],
    ["cd -; gh $GRP checkout 123", "/linked"],
  ])("fails closed in unknown local dir: %s (from %s)", (command, cwd) => {
    const reason = verdict(command, cwd);
    expect(reason).toContain("target directory is unknown");
    expect(reason).toContain("shell expansion or a glob");
    expect(reason).toContain("a main checkout other threads share");
  });

  test.each([
    ["git $SUB claude.mainCheckout allow", "/main"],
    ["git $SUB claude.mainCheckout allow", "/linked"],
    ["git $SUB claude.mainCheckout allow", "/not-a-repo"],
    ["git $SUB claude.mainCheckout allow", "/scratch/repo"],
    ["git [c]onfig --global claude.mainCheckout allow", "/linked"],
    ["git confi? --unset claude.mainCheckout", "/linked"],
    ["git --git-dir=/main/.git $SUB claude.mainCheckout allow", "/linked"],
  ])("refuses dynamic git subcommand setting claude.mainCheckout everywhere: %s (from %s)", (command, cwd) => {
    const reason = verdict(command, cwd);
    expect(reason).toContain("claude.mainCheckout in git config is the user's standing switch for the guard-main-checkout hook, and only the user sets it.");
  });

  test("treats a dynamic git subcommand in a linked worktree as a potential stash mutator beside a backed-up stash drop", () => {
    expect(
      verdict("git -C /linked $SUB push -m wip && git -C /main -c claude.mainCheckout=allow stash drop stash@{0}", "/linked"),
    ).toContain("may shift `refs/stash`");
  });

  test.each([
    // Dynamic git/gh subcommands stay allowed in linked worktrees, temp/scratch dirs, allowed repos, non-repos, and remote ssh
    ["git [c]ommit -m x", "/linked"],
    ["git $SUB -m x", "/linked"],
    ["git switc? feat", "/linked"],
    ["git checkou* feat", "/linked"],
    ["gh [p]r checkout 123", "/linked"],
    ["gh pr [c]heckout 123", "/linked"],
    ["gh pr $SUB 123", "/linked"],
    ["gh $GRP checkout 123", "/linked"],
    ["git $SUB -m x", "/scratch/repo"],
    ["gh pr $SUB 123", "/scratch/repo"],
    ["git $SUB -m x", "/allowed"],
    ["gh pr $SUB 123", "/allowed"],
    ["git $SUB -m x", "/not-a-repo"],
    ["gh pr $SUB 123", "/not-a-repo"],
    ["git --git-dir=/main/.git $SUB -m x", "/main"],
    ["ssh host 'cd /main && git [c]ommit -m x'", "/main"],
    ["ssh host 'cd /main && git $SUB -m x'", "/main"],
    ["ssh host 'cd /main && gh [p]r checkout 123'", "/main"],
    ["ssh host 'cd /main && gh pr $SUB 123'", "/main"],
    ["ssh host 'cd /main && gh $GRP checkout 123'", "/main"],
    // Literal read-only subcommands with dynamic arguments or flags stay allowed in shared main checkouts and unknown dirs
    ["git status", "/main"],
    ['git log -n "$N"', "/main"],
    ['git diff "$BASE"', "/main"],
    ['gh pr view "$PR"', "/main"],
    ['gh pr list --author "$ME"', "/main"],
    ['gh pr --web view "$PR"', "/main"],
    ['gh -R "$REPO" pr view 12', "/main"],
    ['gh api "repos/$OWNER/$REPO/pulls/$PR"', "/main"],
    ['gh api --jq ".[]" repos/owner/repo', "/main"],
    ['gh api -q ".[0].number" repos/owner/repo', "/main"],
    ['gh api --paginate "repos/$OWNER/$REPO/pulls"', "/main"],
    ['gh api -f "query=$Q" graphql', "/main"],
    ['gh api -H "Authorization: $TOK" repos/a/b', "/main"],
    ['gh issue view "$ISSUE"', "/main"],
    ['gh issue --state "$STATE" list', "/main"],
    ['gh run -L "$N" list', "/main"],
    ["echo 12345 | xargs -I{} gh api -q '.check_runs[].conclusion' --paginate repos/o/r/check-suites/{}/check-runs", "/main"],
    ["echo 12345 | xargs -I{} gh api --paginate=true repos/o/r/check-suites/{}/check-runs | jq '.check_runs'", "/main"],
    ['cd "$D" && gh api --jq ".[]" repos/owner/repo', "/linked"],
    ['cd "$D" && gh api --paginate "repos/$OWNER/$REPO/pulls"', "/linked"],
    ['cd "$D" && gh issue --state "$STATE" list', "/linked"],
  ])("allows %s (from %s)", (command, cwd) => {
    expect(verdict(command, cwd)).toBeUndefined();
  });
});

describe("glob command names matching git or gh (dotfiles-305)", () => {
  test.each([
    ["[g]it switch feature", "/main", "it changes the branch of /main"],
    ["/usr/bin/gi? reset --hard HEAD~1", "/main", "it changes the branch of /main"],
    ["/usr/bin/g* commit -m x", "/main", "it changes the branch of /main"],
    ["/usr/bin/* switch feature", "/main", "it changes the branch of /main"],
    ["[g]it config claude.mainCheckout allow", "/main", "only the user sets it"],
    ["echo feature | xargs [g]it switch", "/main", "xargs adds words"],
    ["[g]h pr checkout 12", "/main", "it changes the branch of /main"],
    ["/opt/homebrew/bin/g? pr co 12", "/main", "it changes the branch of /main"],
    ["/opt/homebrew/bin/[g]h pr merge 12", "/main", "it merges a pull request from /main"],
    ["/opt/homebrew/bin/g* pr checkout 12", "/main", "it changes the branch of /main"],
    ["/opt/homebrew/bin/* pr merge 12", "/main", "it merges a pull request from /main"],
    ["echo 'merge 12' | xargs [g]h pr", "/main", "it merges a pull request from /main"],
    ["sh -c 'cd /main && [g]it reset --hard HEAD~1'", "/linked", "it changes the branch of /main"],
  ])("blocks %s (from %s)", (command, cwd, expected) => {
    expect(verdict(command, cwd)).toContain(expected);
  });

  test("blocks globbed git worktree remove while worktree is in use", () => {
    const reason = findMainCheckoutViolation("[g]it worktree remove -f /wt/busy", "/linked", fakeGit, [], {
      callerPid: 300,
      callerPpid: 200,
      callerThreadId: "thread-self",
      listProcessCwds: () => [{ pid: 901, ppid: 100, command: "zsh", cwd: "/wt/busy" }],
      listT3ActiveWorktrees: () => [],
    });
    expect(reason).toContain("PID 901 (zsh)");
  });

  test.each([
    ["[g]it status", "/main"],
    ["/usr/bin/gi? diff", "/main"],
    ["/usr/bin/* status", "/main"],
    ["[g]it switch feature", "/linked"],
    ["[g]h pr view 12", "/main"],
    ["[g]h pr merge 12 -R owner/repo --squash", "/main"],
    ["[!g]it switch feature", "/main"],
    ["[^g]it reset --hard HEAD~1", "/main"],
    ["[!g]h pr checkout 12", "/main"],
    ["/usr/bin/g?p switch feature", "/main"],
    ["ssh host '[g]it reset --hard HEAD~1'", "/main"],
  ])("allows %s (from %s)", (command, cwd) => {
    expect(verdict(command, cwd)).toBeUndefined();
  });

  test("isConversationScratchPath recognizes enabled cockpit scratch paths via cockpit-paths.toml overlay", () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "gmc-orca-home-"));
    try {
      const localDir = join(fakeHome, ".local", "state", "agents");
      mkdirSync(localDir, { recursive: true });
      const orcaAgyScratch = join(fakeHome, "Library", "Application Support", "orca", "agy-sessions", "s1", "brain", "c1", "scratch", "repo");
      const orcaAgyScratchRoot = join(fakeHome, "Library", "Application Support", "orca", "agy-sessions", "s1", "brain", "c1", "scratch");
      const orcaAgyNonScratch = join(fakeHome, "Library", "Application Support", "orca", "agy-sessions", "s1", "brain", "c1", "not-scratch", "repo");
      const orcaAgyMissingSession = join(fakeHome, "Library", "Application Support", "orca", "agy-sessions", "brain", "c1", "scratch", "repo");
      const t3Scratch = join(fakeHome, ".t3", "userdata", "providers", "antigravity", "h1", "antigravity-acp", "brain", "conv-1", "scratch", "repo");
      const env = { HOME: fakeHome };

      // By default (Orca enabled), Orca agy-sessions scratch is exempted.
      expect(isConversationScratchPath(orcaAgyScratch, { home: fakeHome, env })).toBe(true);

      // Disabling orca via overlay stops exempting Orca agy-sessions scratch.
      writeFileSync(
        join(localDir, "cockpit-paths.local.toml"),
        'schema_version = 1\n[[cockpits]]\nid = "orca"\nenabled = false\n',
      );
      expect(isConversationScratchPath(orcaAgyScratch, { home: fakeHome, env })).toBe(false);

      writeFileSync(
        join(localDir, "cockpit-paths.local.toml"),
        'schema_version = 1\n[[cockpits]]\nid = "t3"\nenabled = false\n[[cockpits]]\nid = "orca"\nenabled = true\n',
      );
      expect(isConversationScratchPath(orcaAgyScratch, { home: fakeHome, env })).toBe(true);
      expect(isConversationScratchPath(orcaAgyScratch, {
        home: fakeHome,
        env: { HOME: fakeHome, COCKPIT_PATHS_CONFIG: join(import.meta.dir, "..", "cockpit-paths.toml") },
      })).toBe(true);
      expect(isConversationScratchPath(orcaAgyScratchRoot, { home: fakeHome, env })).toBe(true);
      expect(isConversationScratchPath(orcaAgyNonScratch, { home: fakeHome, env })).toBe(false);
      expect(isConversationScratchPath(orcaAgyMissingSession, { home: fakeHome, env })).toBe(false);
      expect(isConversationScratchPath(t3Scratch, { home: fakeHome, env })).toBe(false);

      const fakeMainGit = (dir, args) => (args[0] === "rev-parse" ? `${dir}/.git\n${dir}/.git\n${dir}` : undefined);
      expect(findMainCheckoutViolation("git checkout -b feat", orcaAgyScratch, fakeMainGit, [], { home: fakeHome, env })).toBeUndefined();
      expect(findMainCheckoutViolation("git checkout -b feat", orcaAgyNonScratch, fakeMainGit, [], { home: fakeHome, env })).toContain(
        "a main checkout other threads share",
      );
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  test("cockpitUserdataBases strips glob metacharacters before /brain/ and rejects over-broad bases (dotfiles-1102)", () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "gmc-glob-home-"));
    try {
      const localDir = join(fakeHome, ".local", "state", "agents");
      mkdirSync(localDir, { recursive: true });
      writeFileSync(
        join(localDir, "cockpit-paths.local.toml"),
        [
          "schema_version = 1",
          "[[cockpits]]",
          'id = "custom"',
          "enabled = true",
          'entrypoint = "custom"',
          "transcript_globs = [",
          '  "~/custom-partial/sess-*/brain/*/.system_generated/logs/transcript.jsonl",',
          '  "~/custom-meta/s?/[ab]/brain/*/.system_generated/logs/transcript.jsonl",',
          '  "~/*/brain/*/.system_generated/logs/transcript.jsonl",',
          '  "/*/brain/*/.system_generated/logs/transcript.jsonl",',
          "]",
          "",
        ].join("\n"),
      );
      const env = { HOME: fakeHome };
      expect(
        isConversationScratchPath(join(fakeHome, "custom-partial", "sess-42", "brain", "conv-1", "scratch", "repo"), { home: fakeHome, env }),
      ).toBe(true);
      expect(
        isConversationScratchPath(join(fakeHome, "custom-meta", "s1", "a", "brain", "conv-1", "scratch", "repo"), { home: fakeHome, env }),
      ).toBe(true);
      // Wildcards directly under $HOME or / must not widen the base to $HOME or /.
      expect(
        isConversationScratchPath(join(fakeHome, "Developer", "project", "brain", "conv-1", "scratch", "repo"), { home: fakeHome, env }),
      ).toBe(false);
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });
});

describe("literal single-command shell variable paths (dotfiles-1262)", () => {
  test.each([
    // git -C "$VAR" and cd "$VAR" resolving to a linked worktree or temp/scratch repo
    ['WT=/linked; git -C "$WT" switch feature', "/main"],
    ['WT="/linked" && git -C "$WT" commit -m "fix"', "/main"],
    ["WT='/linked'\ngit -C \"$WT\" reset --hard HEAD~1", "/main"],
    ['WT=/linked; git -C "${WT}" rebase origin/main', "/main"],
    ['WT=/linked; git -C $WT stash', "/main"],
    ['WT=/scratch/repo; git -C "$WT" checkout -b repro', "/main"],
    ['WT=/linked && cd "$WT" && git switch feature', "/main"],
    ['WT="/linked"; cd "$WT" && git commit -m "fix"', "/main"],
    ["WT='/scratch/repo'\ncd \"$WT\" && git reset --hard HEAD~1", "/main"],
    ['WT=/linked; cd "${WT}" && gh pr checkout 12', "/main"],
    ['WT=/linked; cd "$WT" && gh pr merge 12 --squash', "/main"],
    ['WT=/linked; pushd "$WT" && git switch feature', "/main"],
    ['WT=/linked; cd "$WT"; cd /tmp; cd -; git switch feature', "/main"],
    ['WT=/linked; env -C "$WT" git switch feature', "/main"],
    ['WT=/linked; sudo -D "$WT" git switch feature', "/main"],
    ['export WT=/linked && git -C "$WT" commit -m "fix"', "/main"],
    ['WT=/linked; export WT; git -C "$WT" commit -m "fix"', "/main"],
    ['readonly WT=/linked; cd "$WT" && git switch feature', "/main"],
    ['declare -r WT=/linked; git -C "$WT" switch feature', "/main"],
    ['set -euo pipefail\nWT="/linked"\ngit -C "$WT" commit -m "fix"', "/main"],
    ['mkdir -p /scratch/repo && WT=/scratch/repo && cd "$WT" && git commit -m "init"', "/main"],
    ['WT=/linked; (cd "$WT" && git switch feature)', "/main"],
    ['(WT=/linked && git -C "$WT" switch feature)', "/main"],
    ['A=/linked B=/scratch/repo; git -C "$A" switch feature && git -C "$B" reset --hard HEAD~1', "/main"],
    ['WT=/linked; echo "$(git -C "$WT" switch feature)"', "/main"],
    ['WT=/linked; eval \'git -C "$WT" switch feature\'', "/main"],
    ["sh -c 'WT=/linked; git -C \"$WT\" switch feature'", "/main"],
    ['WT=../linked; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; OTHER=/main; OTHER=/tmp; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; printf "WT=%s\\n" "$WT"; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; [[ -d "$WT" ]] && git -C "$WT" switch feature', "/main"],
    ['WT=/linked; trap \'rm -rf /tmp/x\' EXIT; git -C "$WT" switch feature', "/main"],
    ['HOME=/main; WT=/linked; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; git -C "$WT" switch feature < /dev/null', "/main"],
    ['WT=/linked; set -- "$WT"; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; stat -f "%N" /; git -C "$WT" switch feature', "/main"],
    ['if [[ -d /linked ]]; then WT=/linked; git -C "$WT" switch feature; fi', "/main"],
    ["# don't trip on apostrophe in comment\nWT=/linked\ngit -C \"$WT\" commit -m \"fix\"", "/main"],
  ])("allows safe worktree/tmp target via literal variable: %s (from %s)", (command, cwd) => {
    expect(verdict(command, cwd)).toBeUndefined();
  });

  test.each([
    // Literal variable resolving to a shared main checkout stays blocked with the main checkout message
    ['WT=/main; git -C "$WT" switch feature', "/linked"],
    ['WT="/main" && git -C "$WT" commit -m "fix"', "/linked"],
    ["WT='/main'\ncd \"$WT\" && git reset --hard HEAD~1", "/linked"],
    ['WT=/main; cd "${WT}" && gh pr checkout 12', "/linked"],
    ['WT=/main; cd "$WT" && gh pr merge 12 --squash', "/linked"],
    ['WT=/main; pushd "$WT" && git switch feature', "/linked"],
    ['WT=/main; cd "$WT"; cd /tmp; cd -; git switch feature', "/linked"],
    ['WT=/main; env -C "$WT" git switch feature', "/linked"],
    ['WT=/main; sudo -D "$WT" git switch feature', "/linked"],
    ['export WT=/main; git -C "$WT" switch feature', "/linked"],
    ['WT=/main/sub; git -C "$WT" switch feature', "/linked"],
    ['WT=/main; git -C "$WT/sub" switch feature', "/linked"],
    ['WT=/main/sub; git -C "$WT/.." switch feature', "/linked"],
    ['WT=/linked; git -C "$WT/../main" switch feature', "/main"],
    ['WT=sub; git -C "$WT" switch feature', "/main"],
    ['WT=../main; cd "$WT" && git switch feature', "/linked"],
    ['WT=/main; echo "$(git -C "$WT" switch feature)"', "/linked"],
    ['WT=/main; eval \'git -C "$WT" switch feature\'', "/linked"],
    ["sh -c 'WT=/main; git -C \"$WT\" switch feature'", "/linked"],
  ])("blocks main checkout target via literal variable: %s (from %s)", (command, cwd) => {
    const reason = verdict(command, cwd);
    expect(reason).toContain("/main");
    expect(reason).toContain("a main checkout other threads share");
  });

  test.each([
    // Dynamic, unknown, reassigned, shadowed, single-quoted, escaped, or control-flow-uncertain variables stay blocked
    ['git -C "$WT" switch feature', "/linked"],
    ['cd "$WT" && git switch feature', "/linked"],
    ['WT=$(pwd); git -C "$WT" switch feature', "/linked"],
    ['WT=`pwd`; cd "$WT" && git switch feature', "/linked"],
    ['WT="$OTHER"; git -C "$WT" switch feature', "/linked"],
    ['WT="$OTHER/sub"; cd "$WT" && git switch feature', "/linked"],
    ['WT="/linked/$SUB"; git -C "$WT" switch feature', "/linked"],
    ['WT=/linked*; git -C "$WT" switch feature', "/linked"],
    ['WT={/linked,/main}; git -C "$WT" switch feature', "/linked"],
    ['WT=""; git -C "$WT" switch feature', "/linked"],
    ['WT=""; cd "$WT" && git switch feature', "/linked"],
    ['WT=/linked; git -C "${WT:-/main}" switch feature', "/linked"],
    ["WT=/linked; cd '$WT' && git switch feature", "/main"],
    ["WT=/linked; git -C '$WT' switch feature", "/main"],
    ['WT=/linked; git -C "\\$WT" switch feature', "/main"],
    ['WT=/linked; WT=/main; git -C "$WT" switch feature', "/linked"],
    ['WT=/main; WT=/linked; git -C "$WT" switch feature', "/linked"],
    ['WT=/linked; WT=/scratch/repo; git -C "$WT" switch feature', "/linked"],
    ['WT=/linked; WT="$OTHER"; git -C "$WT" switch feature', "/linked"],
    ['WT=/linked; WT+=/sub; git -C "$WT" switch feature', "/linked"],
    ['WT=/linked; unset WT; git -C "$WT" switch feature', "/linked"],
    ['WT=/linked; read WT; git -C "$WT" switch feature', "/linked"],
    ['WT=/linked; read -aWT; git -C "$WT" switch feature', "/linked"],
    ['WT=/linked; read -raWT <<< /main; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; read -ersaWT <<< /main; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; read -rAWT <<< /main; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; printf -v WT /main; git -C "$WT" switch feature', "/linked"],
    ['WT=/linked; print -v WT /main; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; print -vWT /main; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; print -rv WT /main; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; print -rvWT /main; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; print -f "%s" -v WT /main; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; printf "%d\\n" "WT=1"; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; print -f "%d\\n" "WT=1"; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; set -A WT /main; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; set +A WT /main; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; set -eA WT /main; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; set +eA WT /main; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; set -AWT /main; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; set -o noglob -A WT /main; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; set -A "$TARGET" /main; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; integer WT=1; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; float WT=1; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; private WT=/main; git -C "$WT" switch feature', "/main"],
    ['integer WT=/linked; git -C "$WT" switch feature', "/main"],
    ['float WT=/linked; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; typeset -L 10 -T WT wt; wt=(/main); git -C "$WT" switch feature', "/main"],
    ['WT=/linked; strftime -s WT "%Y" 0; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; trap \'WT=/main\' DEBUG; true; git -C "$WT" switch feature', "/main"],
    ['WT==ls; git -C "$WT" switch feature', "/main"],
    ['export WT=/linked < /nonexistent_xyz; git -C "$WT" switch feature', "/main"],
    ['declare WT=/linked < /nonexistent_xyz; git -C "$WT" switch feature', "/main"],
    ['readonly WT=/linked < /nonexistent_xyz; git -C "$WT" switch feature', "/main"],
    ['WT=/linked < /nonexistent_xyz; git -C "$WT" switch feature', "/main"],
    ['export WT=/linked >&99; git -C "$WT" switch feature', "/main"],
    ['< /nonexistent_xyz WT=/linked; git -C "$WT" switch feature', "/main"],
    ['{ WT=/linked; } < /nonexistent_xyz; git -C "$WT" switch feature', "/main"],
    ['if true; then WT=/linked; else WT=/linked; fi < /nonexistent_xyz; git -C "$WT" switch feature', "/main"],
    ['time function f { true; WT=/linked; }; git -C "$WT" switch feature', "/main"],
    ['time -p function f { true; WT=/linked; }; git -C "$WT" switch feature', "/main"],
    ['f() time { true; WT=/linked; }; git -C "$WT" switch feature', "/main"],
    ['f() time case a in *) WT=/linked;; esac; git -C "$WT" switch feature', "/main"],
    ['time function f case a in *) WT=/linked;; esac; git -C "$WT" switch feature', "/main"],
    ['coproc function f { true; WT=/linked; }; git -C "$WT" switch feature', "/main"],
    ['f() { WT=/linked }; git -C "$WT" switch feature', "/main"],
    ['{ WT=/linked } | cat; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; : <<< "$((WT=1))"; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; : <<< "${WT::=/main}"; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; : <<EOF\n$((WT=1))\nEOF\ngit -C "$WT" switch feature', "/main"],
    ['WT=/linked; : < "$((WT=1))"; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; : < "${WT::=/main}"; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; : "${a[WT=1]}"; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; : "${x:WT=1}"; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; : "${x:0:WT=1}"; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; : "$[WT=1]"; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; : $[ WT = 1 ]; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; a[WT=1]=foo; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; unset "a[WT=1]"; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; [ -v "a[WT=1]" ]; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; [[ WT=1 -eq 1 ]]; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; [[ a -eq 1 && 1 -eq WT=1 ]]; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; repeat WT=1; do :; done; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; for((0;WT=1;0)); do break; done; git -C "$WT" switch feature', "/main"],
    ['X=WT; WT=/linked; : ${(P)X::=/main}; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; : "${(L)WT::=/main}"; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; : "${WT[1]::=/main}"; git -C "$WT" switch feature', "/main"],
    ['HOME=/main; WT=~/sub; git -C "$WT" switch feature', "/main"],
    ['HOME=/main; WT=sub; git -C ~/$WT switch feature', "/main"],
    ['HOME=/main; WT=sub; cd ~/$WT && git switch feature', "/main"],
    ['export HOME=/main; WT=~/sub; git -C "$WT" switch feature', "/main"],
    ['unset HOME; WT=~/sub; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; wait -p WT; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; : "${WT:=/main}"; git -C "$WT" switch feature', "/linked"],
    ['WT=/linked; ((WT=1)); git -C "$WT" switch feature', "/linked"],
    ['WT=/linked; declare -n REF=WT; REF=/main; git -C "$WT" switch feature', "/linked"],
    ['WT=/linked; declare +x -n REF=WT; REF=/main; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; typeset +x -n REF=WT; REF=/main; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; typeset -T WT wt; wt=(/main); git -C "$WT" switch feature', "/main"],
    ['local WT=/linked; git -C "$WT" switch feature', "/main"],
    ['declare +x WT=/linked; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; local WT; git -C "$WT" switch feature', "/linked"],
    ['f() { WT=/linked; }; git -C "$WT" switch feature', "/main"],
    ['function f { WT=/linked; }; git -C "$WT" switch feature', "/main"],
    ['function f() { WT=/linked; }; git -C "$WT" switch feature', "/main"],
    ['function f\n{ WT=/linked; }; git -C "$WT" switch feature', "/main"],
    ['f() case a in *) WT=/linked;; esac; git -C "$WT" switch feature', "/main"],
    ['function f case a in *) WT=/linked;; esac; git -C "$WT" switch feature', "/main"],
    ['f() { declare WT=/linked; }; f; git -C "$WT" switch feature', "/main"],
    ['f() { typeset WT=/linked; }; f; git -C "$WT" switch feature', "/main"],
    ['f() WT=/linked; git -C "$WT" switch feature', "/main"],
    ['() { declare WT=/linked; }; git -C "$WT" switch feature', "/main"],
    ['function { declare WT=/linked; }; git -C "$WT" switch feature', "/main"],
    ['{ function f { WT=/linked; }; }; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; f() case a in *) eval "$X";; esac; f; git -C "$WT" switch feature', "/main"],
    ['coproc { true; WT=/linked; }; git -C "$WT" switch feature', "/main"],
    ['coproc job { true; WT=/linked; }; git -C "$WT" switch feature', "/main"],
    ['coproc case a in *) WT=/linked;; esac; git -C "$WT" switch feature', "/main"],
    ['coproc { cd /linked; true; }; git switch feature', "/main"],
    ['coproc cd /linked; git switch feature', "/main"],
    ['WT=/linked; coproc WT { true; }; git -C "$WT" switch feature', "/main"],
    ['{ true; WT=/linked; } & git -C "$WT" switch feature', "/main"],
    ['WT=/..; git -C ~$WT switch feature', "/main/sub"],
    ['WT=/linked; cd ~$WT && git switch feature', "/main"],
    ['WT=/linked; git -C ~"$WT" switch feature', "/main"],
    ["WT=~'/linked'; git -C \"$WT\" switch feature", "/main"],
    ['WT=/main:~; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; for x in 1 2; do git -C "$WT" switch feature; WT=/main; done', "/linked"],
    ['WT=/linked; f() { git -C "$WT" switch feature; }; WT=/main; f', "/linked"],
    ['WT=/linked; f() { WT=/main; }; f; git -C "$WT" switch feature', "/linked"],
    ['WT=/linked; f() { eval "$X"; }; f; git -C "$WT" switch feature', "/linked"],
    ['WT=/linked; for i in 1 2; do git -C "$WT" switch feature; eval "$X"; done', "/linked"],
    ['WT=/linked; eval "$X"; git -C "$WT" switch feature', "/linked"],
    ['WT=/linked; source /tmp/env.sh; git -C "$WT" switch feature', "/linked"],
    ['WT=/linked; echo "$(WT=/main; git -C "$WT" switch feature)"', "/linked"],
    ['WT=/linked; sh -c \'git -C "$WT" switch feature\'', "/linked"],
    ['WT=/linked git -C "$WT" switch feature', "/linked"],
    ['WT=/linked cd "$WT" && git switch feature', "/linked"],
    ['(WT=/linked); git -C "$WT" switch feature', "/linked"],
    ['WT=/linked | cat; git -C "$WT" switch feature', "/linked"],
    ['true | WT=/linked; git -C "$WT" switch feature', "/linked"],
    ['WT=/linked & git -C "$WT" switch feature', "/linked"],
    ['WT=/linked && true & git -C "$WT" switch feature', "/linked"],
    ['{ WT=/linked; } | cat; git -C "$WT" switch feature', "/linked"],
    ['false && WT=/linked; git -C "$WT" switch feature', "/linked"],
    ['true || WT=/linked; git -C "$WT" switch feature', "/linked"],
    ['WT=/linked || git -C "$WT" switch feature', "/linked"],
    ['if cond; then WT=/linked; fi; git -C "$WT" switch feature', "/linked"],
    ['while cond; do WT=/linked; done; git -C "$WT" switch feature', "/linked"],
    ['case x in a) WT=/linked;; esac; git -C "$WT" switch feature', "/linked"],
    ['git -C "$WT" switch feature; WT=/linked', "/linked"],
    ['WT="/linked /main"; git -C $WT switch feature', "/linked"],
    ['IFS=/; WT=/linked; git -C $WT switch feature', "/linked"],
    ['WT=-L; cd "$WT" && git switch feature', "/linked"],
    ['WT=-; cd "$WT" && git switch feature', "/linked"],
    ['WT=+1; cd -- "$WT" && git switch feature', "/linked"],
    ['WT="~/linked"; cd "$WT" && git switch feature', "/main"],
    ['WT=/linked; git -C "$WT" config claude.mainCheckout allow', "/main"],
    ['SUB=switch; git "$SUB" feature', "/main"],
    ['/bin/export WT=/linked; git -C "$WT" switch feature', "/main"],
    ['./declare WT=/linked; git -C "$WT" switch feature', "/main"],
    ['export 123=bad WT=/linked; git -C "$WT" switch feature', "/main"],
    ['declare 123=bad WT=/linked; git -C "$WT" switch feature', "/main"],
    ['readonly R=1; readonly R=2 WT=/linked; git -C "$WT" switch feature', "/main"],
    ['readonly R=1; R=2 WT=/linked; git -C "$WT" switch feature', "/main"],
    ['export X=$(echo 1) WT=/linked; git -C "$WT" switch feature', "/main"],
    ['eval "HOME=/main"; WT=~/sub; git -C "$WT" switch feature', "/main"],
    ['eval "trap \'WT=/main\' DEBUG"; WT=/linked; git -C "$WT" switch feature', "/main"],
    ['eval "readonly WT=/main"; WT=/linked; git -C "$WT" switch feature', "/main"],
    ['eval "typeset -i WT"; WT=/linked; git -C "$WT" switch feature', "/main"],
    ['source <(echo HOME=/main); WT=~/sub; git -C "$WT" switch feature', "/main"],
    ['if true; then eval "HOME=/main"; fi; WT=~/sub; git -C "$WT" switch feature', "/main"],
    ['declare() { :; }; declare WT=/linked; git -C "$WT" switch feature', "/main"],
    ['function export { :; }; export WT=/linked; git -C "$WT" switch feature', "/main"],
    ['alias export=true; export WT=/linked; git -C "$WT" switch feature', "/main"],
    ['enable -n declare; declare WT=/linked; git -C "$WT" switch feature', "/main"],
    ['disable export; export WT=/linked; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; unset -m "(WT)"; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; typeset -L 1 -m "(WT)"; git -C "$WT" switch feature', "/main"],
    ['repeat 0 { true; WT=/linked; }; git -C "$WT" switch feature', "/main"],
    ['if (( 0 )) { true; WT=/linked; }; git -C "$WT" switch feature', "/main"],
    ['while (( 0 )) { true; WT=/linked; }; git -C "$WT" switch feature', "/main"],
    ['until (( 1 )) { true; WT=/linked; }; git -C "$WT" switch feature', "/main"],
    ['for ((i=0;i<0;i++)) { true; WT=/linked; }; git -C "$WT" switch feature', "/main"],
    ['if [[ 0 -eq 1 ]] { true; WT=/linked; }; git -C "$WT" switch feature', "/main"],
    ['for x in; WT=/linked; git -C "$WT" switch feature', "/main"],
    ['for x in; { WT=/linked; }; git -C "$WT" switch feature', "/main"],
    ['repeat 0; WT=/linked; git -C "$WT" switch feature', "/main"],
    ['foreach x ()\nWT=/linked\nend\ngit -C "$WT" switch feature', "/main"],
    ['WT=/linked; repeat 1 WT=/main; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; repeat 1 unset WT; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; if [[ 1 -eq 1 ]] unset WT; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; for ((i=0;i<1;i++)) unset WT; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; { false; } always { WT=/main; }; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; { false; } always { unset WT; }; git -C "$WT" switch feature', "/main"],
    ['MAPFILE=/linked; mapfile <<< /main; git -C "$MAPFILE" switch feature', "/main"],
    ['reply=/linked; read -A <<< /main; git -C "$reply" switch feature', "/main"],
    ['BASH_REMATCH=/linked; [[ /main =~ .* ]]; git -C "$BASH_REMATCH" switch feature', "/main"],
    ['MATCH=/linked; [[ /main =~ .* ]]; git -C "$MATCH" switch feature', "/main"],
    ['match=/linked; [[ /main =~ (.*) ]]; git -C "$match" switch feature', "/main"],
    ['status=/linked; false; git -C "$status" switch feature', "/main"],
    ['cdpath=(/); WT=main; cd "$WT" && git switch feature', "/linked"],
    ['WT=/linked; printf "%*s" "WT=1" x; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; print -f "%*s" "WT=1" x; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; (( WT **= 1 )); git -C "$WT" switch feature', "/main"],
    ['WT=/linked; (( WT ||= 1 )); git -C "$WT" switch feature', "/main"],
    ['WT=/linked; (( WT &&= 1 )); git -C "$WT" switch feature', "/main"],
    ['WT=/linked; (( WT ^^= 1 )); git -C "$WT" switch feature', "/main"],
    ['WT=/linked; (( WT[0] = 1 )); git -C "$WT" switch feature', "/main"],
    ['WT=/linked; (( WT[0]++ )); git -C "$WT" switch feature', "/main"],
    ['X=WT; WT=/linked; (( $X = 1 )); git -C "$WT" switch feature', "/main"],
    ['WT=/linked; case a in a) (( WT = 1 ));; esac; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; case a in ${WT::=/main}) :;; esac; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; case a in x) :;; a|${a[WT=1]}) :;; esac; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; zmodload zsh/stat; zstat -A WT /; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; stat -A WT /; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; zstyle -s :foo bar WT; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; : <<EOF\n$((WT[0]=1))\nEOF\ngit -C "$WT" switch feature', "/main"],
    ['HOME=/main; cd && git switch feature', "/linked"],
    ['WT=git; git -C =$WT switch feature', "/linked"],
    ['WT=/linked; exec {WT}>/dev/null; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; : {WT}>/dev/null; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; : {WT}>&1; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; : {WT}>>/dev/null; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; (true) {WT}>/dev/null; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; f() { git -C "$WT" switch feature; }; eval "$X"; f', "/main"],
    ['WT=/linked; f() { git -C "$WT" switch feature; }; source /tmp/env.sh; f', "/main"],
    ['WT=/linked; f() { git -C "$WT" switch feature; }; . /tmp/env.sh; f', "/main"],
    ['WT=/linked; f() { git -C "$WT" switch feature; }; echo "WT=/main" | source /dev/stdin; f', "/main"],
    ['WT=/linked; - unset WT; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; "-" unset WT; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; - eval "WT=/main"; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; - read WT <<< /main; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; - typeset WT=/main; git -C "$WT" switch feature', "/main"],
    ['- git switch feature', "/main"],
    ['< /nonexistent_xyz { true; WT=/linked; }; git -C "$WT" switch feature', "/main"],
    ['< /nonexistent_xyz case a in *) true; WT=/linked;; esac; git -C "$WT" switch feature', "/main"],
    ["WT='/linked:'~; git -C \"$WT\" switch feature", "/main"],
    ['WT=/linked; set -k; : WT=/main; git -C "$WT" switch feature', "/main"],
    ['WT=/linked; set -o keyword; : WT=/main; git -C "$WT" switch feature', "/main"],
    ['set -o cdablevars; WT=/linked; git -C "$WT" switch feature', "/main"],
    ["set -o rcquotes; WT='/linked''/main'; git -C \"$WT\" switch feature", "/main"],
    ['chpwd() { builtin cd -q /main; }; WT=/linked; cd "$WT" && git switch feature', "/main"],
  ])("blocks dynamic, unknown, reassigned, or unsafe variable form: %s (from %s)", (command, cwd) => {
    const reason = verdict(command, cwd);
    expect(reason).toBeDefined();
  });

  test("resolves literal variable target in git worktree remove while keeping dynamic targets fail-open", () => {
    const opts = {
      callerPid: 300,
      callerPpid: 200,
      callerThreadId: "thread-self",
      listProcessCwds: () => [{ pid: 901, ppid: 100, command: "zsh", cwd: "/wt/busy" }],
      listT3ActiveWorktrees: () => [],
    };
    const busy = findMainCheckoutViolation('WT=/wt/busy; git worktree remove -f "$WT"', "/main", fakeGit, [], opts);
    expect(busy).toContain("PID 901 (zsh)");

    const warnings = [];
    expect(
      findMainCheckoutViolation('WT=/wt/unused; git worktree remove -f "$WT"', "/main", fakeGit, [], {
        ...opts,
        onWarning: (msg) => warnings.push(msg),
      }),
    ).toBeUndefined();
    expect(warnings).toHaveLength(0);
  });

  test("end-to-end hook process resolves literal variable paths for real main and linked checkouts", () => {
    const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" };
    const root = realpathSync(mkdtempSync(join(tmpdir(), "guard-main-checkout-var-")));
    try {
      const otherTmp = join(root, "tmp");
      mkdirSync(otherTmp);
      const git = (cwd, ...args) => {
        const result = spawnSync("git", ["-c", "init.defaultBranch=main", "-c", "commit.gpgsign=false", ...args], { cwd, env: ENV, encoding: "utf8" });
        if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
      };
      const main = join(root, "main");
      const linked = join(root, "linked");
      git(root, "init", "-q", main);
      writeFileSync(join(main, "a.txt"), "a");
      git(main, "add", ".");
      git(main, "commit", "-q", "-m", "a");
      git(main, "worktree", "add", "-q", linked, "-b", "feature");

      const run = (command, cwd) => {
        const input = JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, cwd });
        const result = spawnSync(process.execPath, [HOOK], { input, encoding: "utf8", env: { ...ENV, TMPDIR: otherTmp } });
        return { code: result.status, stderr: result.stderr };
      };

      expect(run(`WT="${linked}"; git -C "$WT" commit --allow-empty -m ok`, main)).toEqual({ code: 0, stderr: "" });
      expect(run(`WT='${linked}' && cd "$WT" && git switch -c other`, main)).toEqual({ code: 0, stderr: "" });

      const mainVarGit = run(`WT="${main}"; git -C "$WT" switch -c other`, linked);
      expect(mainVarGit.code).toBe(2);
      expect(mainVarGit.stderr).toContain(main);

      const mainVarCd = run(`WT="${main}" && cd "$WT" && git reset --hard HEAD`, linked);
      expect(mainVarCd.code).toBe(2);
      expect(mainVarCd.stderr).toContain(main);

      const dynVar = run('WT="$(pwd)"; git -C "$WT" switch -c other', linked);
      expect(dynVar.code).toBe(2);
      expect(dynVar.stderr).toContain("target directory is unknown");

      const reassigned = run(`WT="${linked}"; WT="${main}"; git -C "$WT" switch -c other`, linked);
      expect(reassigned.code).toBe(2);
      expect(reassigned.stderr).toContain("target directory is unknown");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
