-- Headless offline test suite for ~/.config/nvim (run with: nvim --headless -u NONE -l nvim/tests/config.lua).
local source = debug.getinfo(1, "S").source:sub(2)
local nvim_root = vim.fn.fnamemodify(source, ":p:h:h")
vim.opt.rtp:prepend(nvim_root)
package.path = nvim_root .. "/lua/?.lua;" .. nvim_root .. "/lua/?/init.lua;" .. package.path

local passed = 0
local failed = 0

local function assert_eq(actual, expected, msg)
  if not vim.deep_equal(actual, expected) then
    error(string.format("%s\nexpected: %s\nactual:   %s", msg or "assertion failed", vim.inspect(expected), vim.inspect(actual)), 2)
  end
end

local function assert_true(cond, msg)
  if not cond then
    error(msg or "expected truthy value", 2)
  end
end

local function test(name, fn)
  local ok, err = pcall(fn)
  if ok then
    passed = passed + 1
    print("PASS " .. name)
  else
    failed = failed + 1
    io.stderr:write("FAIL " .. name .. ": " .. tostring(err) .. "\n")
  end
end

-- 1. Options & SSH OSC 52 clipboard
test("options sets core defaults and templ filetype", function()
  local options = require("config.options")
  assert_eq(vim.o.cmdheight, 0, "cmdheight")
  assert_eq(vim.o.laststatus, 3, "laststatus")
  assert_eq(vim.o.winborder, "rounded", "winborder")
  assert_eq(vim.o.swapfile, false, "swapfile")
  assert_eq(vim.o.undofile, true, "undofile")
  assert_eq(vim.filetype.match({ filename = "page.templ" }), "templ", "templ filetype")
  assert_eq(vim.g.loaded_node_provider, 0, "node provider disabled")
  assert_eq(vim.g.loaded_perl_provider, 0, "perl provider disabled")
  assert_eq(vim.g.loaded_python3_provider, 0, "python3 provider disabled")
  assert_eq(vim.g.loaded_ruby_provider, 0, "ruby provider disabled")
  assert_true(type(options.setup_clipboard) == "function", "setup_clipboard exported")
end)

test("lazy config disables luarocks and stores lockfile in state dir", function()
  local lazy_cfg = require("config.lazy")
  assert_eq(lazy_cfg.opts.rocks.enabled, false, "luarocks disabled")
  assert_eq(lazy_cfg.opts.defaults.lazy, true, "lazy default true")
  assert_eq(lazy_cfg.opts.checker.enabled, false, "auto update checker disabled")
  assert_eq(lazy_cfg.opts.lockfile, vim.fn.stdpath("state") .. "/lazy-lock.json", "lockfile in state dir")
  assert_true(type(lazy_cfg.setup) == "function", "setup exported")
end)

test("SSH clipboard uses write-only OSC 52 with local paste cache", function()
  local options = require("config.options")
  local orig_clipboard = vim.g.clipboard
  local sent = {}
  local orig_osc52 = package.loaded["vim.ui.clipboard.osc52"]
  package.loaded["vim.ui.clipboard.osc52"] = {
    copy = function()
      return function(lines)
        sent[#sent + 1] = lines
      end
    end,
  }

  local ok, err = pcall(function()
    vim.g.clipboard = nil
    options.setup_clipboard({ SSH_CONNECTION = "" })
    assert_eq(vim.g.clipboard, nil, "local session should not set OSC 52 clipboard")

    options.setup_clipboard({ SSH_CONNECTION = "1.2.3.4 1234 5.6.7.8 22" })
    assert_true(type(vim.g.clipboard) == "table", "SSH session sets OSC 52 clipboard")
    assert_eq(vim.g.clipboard.name, "OSC 52", "clipboard name")
    vim.g.clipboard.copy["+"]({ "hello" }, "v")
    assert_eq(sent, { { "hello" } }, "copy forwards to OSC 52")
    assert_eq(vim.g.clipboard.paste["+"](), { { "hello" }, "v" }, "paste returns cached value")
  end)

  package.loaded["vim.ui.clipboard.osc52"] = orig_osc52
  vim.g.clipboard = orig_clipboard
  if not ok then
    error(err)
  end
end)

-- 2. Native statusline
test("statusline renders mode, git hunks, file flags, and diagnostics", function()
  local statusline = require("config.statusline")
  statusline.setup()
  assert_eq(vim.o.statusline, "%!v:lua.ConfigStatusline()", "statusline option")

  local unnamed = statusline.render()
  assert_true(unnamed:find("NORMAL", 1, true) ~= nil, "contains mode")
  assert_true(unnamed:find("[No Name]", 1, true) ~= nil, "contains [No Name]")

  vim.b.gitsigns_status_dict = { head = "feat/100%{evil}", added = 2, changed = 1, removed = 3 }
  local with_git = statusline.render()
  assert_true(with_git:find("feat/100%%{evil}", 1, true) ~= nil, "escapes % in git branch")
  assert_true(with_git:find("+2 ~1 -3", 1, true) ~= nil, "contains hunk counts")
  vim.b.gitsigns_status_dict = nil

  local pct_buf = vim.api.nvim_create_buf(true, true)
  vim.api.nvim_buf_set_name(pct_buf, "/tmp/100%real%{x}.lua")
  vim.api.nvim_set_current_buf(pct_buf)
  local with_pct_name = statusline.render()
  assert_true(with_pct_name:find("100%%real%%{x}.lua", 1, true) ~= nil, "escapes % in filename")
  vim.api.nvim_buf_delete(pct_buf, { force = true })
end)

-- 2b. Native buffer tabline
test("tabline renders listed buffers, duplicate names, modified dot, count, and click switch", function()
  local tabline = require("config.tabline")
  tabline.setup()
  assert_eq(vim.o.showtabline, 2, "showtabline always visible")
  assert_eq(vim.o.tabline, "%!v:lua.ConfigTabline()", "tabline option")

  local created = {}
  local function make_buf(path, lines)
    local buf = vim.api.nvim_create_buf(true, false)
    created[#created + 1] = buf
    if path then
      vim.api.nvim_buf_set_name(buf, path)
    end
    if lines then
      vim.api.nvim_buf_set_lines(buf, 0, -1, false, lines)
    end
    return buf
  end

  local main_win = vim.api.nvim_get_current_win()
  local float_win = nil
  local float_buf = nil
  local ok, err = pcall(function()
    local a = make_buf("/tmp/alpha/shared.lua", { "dirty" })
    local b = make_buf("/tmp/beta/shared.lua")
    local c = make_buf("/tmp/100%file.lua")
    local d = make_buf("/tmp/trailing-dir/")
    local e = make_buf("/")
    vim.api.nvim_set_current_buf(a)

    local rendered = tabline.render(200)
    assert_true(rendered:find("%#TabLineSel#%" .. a .. "@v:lua.ConfigTablineClick@ alpha/shared.lua ● %X", 1, true) ~= nil, "active modified disambiguated tab")
    assert_true(rendered:find("%#TabLine#%" .. b .. "@v:lua.ConfigTablineClick@ beta/shared.lua %X", 1, true) ~= nil, "inactive disambiguated tab")
    assert_true(rendered:find("100%%file.lua", 1, true) ~= nil, "escapes % in tab label")
    assert_true(rendered:find(" trailing-dir ", 1, true) ~= nil, "normalizes trailing slash in tab label")
    assert_true(rendered:find(" / ", 1, true) ~= nil, "keeps root slash label non-empty")
    local listed = #vim.fn.getbufinfo({ buflisted = 1 })
    assert_true(rendered:find(string.format(" %d bufs ", listed), 1, true) ~= nil, "renders open buffer count")

    -- Narrow width keeps the active tab visible instead of clipping it off-screen.
    local narrow = tabline.render(40)
    assert_true(narrow:find("%#TabLineSel#%" .. a .. "@v:lua.ConfigTablineClick@ alpha/shared.lua ● %X", 1, true) ~= nil, "narrow render keeps active tab visible")
    assert_true(narrow:find(" ›", 1, true) ~= nil, "narrow render marks right overflow")

    -- Non-left click is ignored; left click switches buffers.
    tabline.click(b, 1, "r")
    assert_eq(vim.api.nvim_get_current_buf(), a, "right click does not switch buffer")
    tabline.click(b, 1, "l")
    assert_eq(vim.api.nvim_get_current_buf(), b, "left click switches current buffer")

    -- Clicking while focused in a floating window switches the underlying editable window, not the float.
    float_buf = vim.api.nvim_create_buf(false, true)
    float_win = vim.api.nvim_open_win(float_buf, true, {
      relative = "editor",
      row = 1,
      col = 1,
      width = 10,
      height = 3,
    })
    tabline.click(c, 1, "l")
    assert_eq(vim.api.nvim_get_current_win(), main_win, "click from float targets editable window")
    assert_eq(vim.api.nvim_get_current_buf(), c, "click from float switches editable window buffer")
    assert_eq(vim.api.nvim_win_get_buf(float_win), float_buf, "float buffer stays untouched")
    vim.api.nvim_win_close(float_win, true)
    float_win = nil
    vim.api.nvim_buf_delete(float_buf, { force = true })
    float_buf = nil

    -- Clicking while focused in a winfixbuf window does not throw E1513.
    vim.wo[main_win].winfixbuf = true
    tabline.click(d, 1, "l")
    assert_eq(vim.api.nvim_get_current_buf(), c, "winfixbuf window stays unchanged without error")
    vim.wo[main_win].winfixbuf = false
    assert_true(e ~= nil, "root slash buffer tested")
  end)

  if vim.api.nvim_win_is_valid(main_win) then
    pcall(function() vim.wo[main_win].winfixbuf = false end)
  end
  if float_win and vim.api.nvim_win_is_valid(float_win) then
    pcall(vim.api.nvim_win_close, float_win, true)
  end
  if float_buf and vim.api.nvim_buf_is_valid(float_buf) then
    pcall(vim.api.nvim_buf_delete, float_buf, { force = true })
  end

  for _, buf in ipairs(created) do
    if vim.api.nvim_buf_is_valid(buf) then
      pcall(vim.api.nvim_buf_delete, buf, { force = true })
    end
  end
  if not ok then
    error(err)
  end
end)

-- 3. Diagnostics UI (cmdline/messages handled by minimal noice.nvim)
test("ui module configures diagnostics without enabling conflicting ui2", function()
  package.loaded["vim._core.ui2"] = nil
  require("config.ui")
  assert_eq(package.loaded["vim._core.ui2"], nil, "config.ui must not load/enable vim._core.ui2 alongside noice.nvim")
  local cfg = vim.diagnostic.config()
  assert_eq(cfg.severity_sort, true, "severity_sort")
  assert_eq(cfg.update_in_insert, false, "update_in_insert")
end)

-- 4. Keymaps & autocmds
test("keymaps and autocmds load cleanly", function()
  vim.g.mapleader = " "
  require("config.keymaps")
  require("config.autocmds")
  local save = vim.fn.maparg("<C-s>", "n", false, true)
  assert_true(save and save.rhs ~= nil, "<C-s> mapped in normal mode")
  local comment = vim.fn.maparg("<C-/>", "n", false, true)
  assert_eq(comment.rhs, "gcc", "<C-/> mapped to gcc")
  local lazy_ui = vim.fn.maparg(" l", "n", false, true)
  assert_eq(lazy_ui.rhs, "<cmd>Lazy<cr>", "<leader>l mapped to Lazy")
  assert_eq(lazy_ui.desc, "Lazy", "<leader>l desc")
  local quit_all = vim.fn.maparg(" qq", "n", false, true)
  assert_eq(quit_all.rhs, "<cmd>qa<cr>", "<leader>qq mapped to quit all")
  assert_eq(quit_all.desc, "Quit all", "<leader>qq desc")

  -- <leader>bo deletes other clean listed buffers without deleting the current buffer.
  local other_clean = vim.api.nvim_create_buf(true, false)
  local current = vim.api.nvim_create_buf(true, false)
  vim.api.nvim_set_current_buf(current)
  vim.api.nvim_buf_set_lines(current, 0, -1, false, { "unsaved change" })
  local bo = vim.fn.maparg(" bo", "n", false, true)
  assert_true(type(bo.callback) == "function", "<leader>bo has Lua callback")
  bo.callback()
  assert_eq(vim.api.nvim_buf_is_valid(current), true, "current modified buffer preserved")
  assert_eq(vim.api.nvim_buf_is_valid(other_clean), false, "other clean buffer deleted")
  vim.api.nvim_buf_delete(current, { force = true })
end)

test("treesitter FileType autocmd scopes folds to non-diff windows showing event.buf", function()
  require("config.autocmds")

  local created_bufs = {}
  local function new_buf(lines)
    local buf = vim.api.nvim_create_buf(true, false)
    vim.api.nvim_buf_set_lines(buf, 0, -1, false, lines or { "local x = 1" })
    created_bufs[#created_bufs + 1] = buf
    return buf
  end

  local ok, err = pcall(function()
    -- Reset to a single clean window.
    vim.cmd("silent! only!")
    local orig_global_foldmethod = vim.api.nvim_get_option_value("foldmethod", { scope = "global" })
    local win_focused = vim.api.nvim_get_current_win()
    local buf_focused = new_buf({ "plain text" })
    vim.api.nvim_win_set_buf(win_focused, buf_focused)
    vim.wo[win_focused][0].foldmethod = "manual"
    vim.wo[win_focused][0].foldexpr = "0"

    -- 1. Firing FileType for a hidden buffer must not mutate the focused window.
    local buf_hidden = new_buf({ "local hidden = true" })
    vim.bo[buf_hidden].filetype = "lua"
    assert_true(vim.treesitter.highlighter.active[buf_hidden] ~= nil, "treesitter started on hidden buffer")
    assert_eq(vim.wo[win_focused].foldmethod, "manual", "hidden buffer keeps focused foldmethod")
    assert_eq(vim.wo[win_focused].foldexpr, "0", "hidden buffer keeps focused foldexpr")

    -- 2. Firing FileType for a buffer in another window updates that window, not the focused one.
    local buf_other = new_buf({ "local function f()", "  return 1", "end" })
    vim.cmd("vsplit")
    local win_other = vim.api.nvim_get_current_win()
    vim.api.nvim_win_set_buf(win_other, buf_other)
    vim.wo[win_other][0].foldmethod = "manual"
    vim.wo[win_other][0].foldexpr = "0"
    vim.api.nvim_set_current_win(win_focused)

    vim.bo[buf_other].filetype = "lua"
    assert_eq(vim.wo[win_focused].foldmethod, "manual", "other-window FileType keeps focused foldmethod")
    assert_eq(vim.wo[win_focused].foldexpr, "0", "other-window FileType keeps focused foldexpr")
    assert_eq(vim.wo[win_other].foldmethod, "expr", "other-window FileType sets target foldmethod")
    assert_eq(vim.wo[win_other].foldexpr, "v:lua.vim.treesitter.foldexpr()", "other-window FileType sets target foldexpr")
    assert_eq(
      vim.api.nvim_get_option_value("foldmethod", { scope = "global" }),
      orig_global_foldmethod,
      "treesitter fold setup only mutates window-local foldmethod"
    )

    -- 3. Diff window keeps foldmethod=diff while a non-diff window showing the same buffer gets expr folds.
    local buf_shared = new_buf({ "local a = 1", "local b = 2" })
    vim.api.nvim_set_current_win(win_focused)
    vim.api.nvim_win_set_buf(win_focused, buf_shared)
    vim.cmd("diffthis")
    local orig_diff_foldexpr = vim.wo[win_focused].foldexpr
    assert_eq(vim.wo[win_focused].diff, true, "focused window in diff mode")
    assert_eq(vim.wo[win_focused].foldmethod, "diff", "diff window starts with foldmethod=diff")

    vim.api.nvim_win_set_buf(win_other, buf_shared)
    vim.wo[win_other][0].diff = false
    vim.wo[win_other][0].foldmethod = "manual"
    vim.wo[win_other][0].foldexpr = "0"

    vim.bo[buf_shared].filetype = "lua"
    assert_eq(vim.wo[win_focused].foldmethod, "diff", "diff window keeps foldmethod=diff on FileType")
    assert_eq(vim.wo[win_focused].foldexpr, orig_diff_foldexpr, "diff window keeps foldexpr on FileType")
    assert_eq(vim.wo[win_other].foldmethod, "expr", "non-diff sibling window gets expr foldmethod")
    assert_eq(vim.wo[win_other].foldexpr, "v:lua.vim.treesitter.foldexpr()", "non-diff sibling window gets treesitter foldexpr")

    -- Re-firing FileType directly while focused in the diff window still preserves diff folding.
    vim.api.nvim_exec_autocmds("FileType", { buffer = buf_shared })
    assert_eq(vim.wo[win_focused].foldmethod, "diff", "re-firing FileType in diff window keeps foldmethod=diff")
    assert_eq(vim.wo[win_focused].foldexpr, orig_diff_foldexpr, "re-firing FileType in diff window keeps foldexpr")
  end)

  pcall(vim.cmd, "silent! diffoff!")
  pcall(vim.cmd, "silent! only!")
  for _, buf in ipairs(created_bufs) do
    if vim.api.nvim_buf_is_valid(buf) then
      pcall(vim.api.nvim_buf_delete, buf, { force = true })
    end
  end
  if not ok then
    error(err)
  end
end)

-- 5. LSP PATH-append & executable guard
test("lsp.append_mason_bin appends existing directory without duplicating", function()
  local lsp = require("config.lsp")
  local tmp = vim.fn.tempname()
  vim.fn.mkdir(tmp, "p")
  local ok, err = pcall(function()
    local env = { PATH = "/usr/bin:/opt/homebrew/bin" }
    assert_eq(lsp.append_mason_bin(tmp, env), true, "first append succeeds")
    assert_eq(env.PATH, "/usr/bin:/opt/homebrew/bin:" .. tmp, "appended at end so system wins")
    assert_eq(lsp.append_mason_bin(tmp, env), false, "second append is no-op")
    assert_eq(lsp.append_mason_bin(tmp .. "/missing", env), false, "missing dir skipped")
  end)
  vim.fn.delete(tmp, "rf")
  if not ok then
    error(err)
  end
end)

test("lsp.enable_available enables only executable servers", function()
  local lsp = require("config.lsp")
  local configured = {}
  local enabled = {}
  local result = lsp.enable_available({
    is_executable = function(bin)
      return bin == "rust-analyzer" or bin == "ruff"
    end,
    configure = function(name, cfg)
      configured[name] = cfg
    end,
    enable = function(name)
      enabled[#enabled + 1] = name
    end,
  })
  assert_eq(result, { "ruff", "rust_analyzer" }, "only executable servers enabled")
  assert_eq(enabled, { "ruff", "rust_analyzer" }, "enable called for executable servers")
  assert_true(configured.rust_analyzer ~= nil, "rust_analyzer config applied")
  assert_true(configured.lua_ls ~= nil, "lua_ls config registered even when not enabled yet")
end)

-- 6. Plugin specs stay lean and match agreed architecture
test("plugin specs are valid tables with expected architecture invariants", function()
  local files = vim.fn.glob(nvim_root .. "/lua/plugins/*.lua", false, true)
  table.sort(files)
  assert_true(#files >= 8, "expected modular plugin spec files")

  local plugins = {}
  for _, file in ipairs(files) do
    local specs = dofile(file)
    assert_true(type(specs) == "table", file .. " must return a table")
    for _, spec in ipairs(specs) do
      local repo = spec[1]
      assert_true(type(repo) == "string" and repo ~= "", file .. " spec missing repo string")
      plugins[repo] = spec
    end
  end

  -- Required core plugins
  for _, required in ipairs({
    "catppuccin/nvim",
    "folke/snacks.nvim",
    "nvim-treesitter/nvim-treesitter",
    "neovim/nvim-lspconfig",
    "mason-org/mason.nvim",
    "saghen/blink.cmp",
    "stevearc/conform.nvim",
    "lewis6991/gitsigns.nvim",
    "folke/which-key.nvim",
    "folke/persistence.nvim",
    "folke/noice.nvim",
    "MeanderingProgrammer/render-markdown.nvim",
  }) do
    assert_true(plugins[required] ~= nil, "missing required plugin: " .. required)
  end

  -- Excluded legacy / bloated plugins
  for _, excluded in ipairs({
    "LazyVim/LazyVim",
    "akinsho/bufferline.nvim",
    "nvim-lualine/lualine.nvim",
    "mfussenegger/nvim-lint",
    "syz51/go-mod.nvim",
    "lervag/vimtex",
    "iamcco/markdown-preview.nvim",
    "folke/flash.nvim",
    "nvim-mini/mini.ai",
  }) do
    assert_eq(plugins[excluded], nil, "excluded plugin should not be present: " .. excluded)
  end

  -- Architectural invariants
  assert_eq(plugins["mason-org/mason.nvim"].opts.PATH, "append", "mason must use PATH=append")
  assert_eq(plugins["stevearc/conform.nvim"].opts.format_on_save, nil, "conform must stay format-on-demand")
  assert_eq(plugins["folke/snacks.nvim"].opts.dashboard.enabled, false, "snacks dashboard disabled")
  assert_eq(plugins["folke/snacks.nvim"].opts.notifier.enabled, false, "snacks notifier disabled")
  assert_eq(
    plugins["folke/snacks.nvim"].opts.picker.sources.explorer.layout,
    { preset = "default", preview = true },
    "snacks explorer uses floating default layout with preview"
  )
  assert_eq(plugins["folke/snacks.nvim"].opts.picker.sources.explorer.auto_close, true, "snacks explorer auto-closes")
  assert_eq(plugins["folke/snacks.nvim"].opts.picker.sources.explorer.jump.close, true, "snacks explorer closes on jump")
  assert_eq(plugins["folke/noice.nvim"].opts.cmdline.view, "cmdline_popup", "noice uses floating cmdline_popup")
  assert_eq(plugins["folke/noice.nvim"].opts.presets.command_palette, true, "noice uses top command_palette preset")
  assert_eq(plugins["folke/noice.nvim"].opts.lsp.hover.enabled, false, "noice keeps LSP hover native")
  assert_eq(plugins["folke/noice.nvim"].opts.routes[1].filter.max_height, 19, "noice 0.12+ route preserves long_message_to_split")
  assert_eq(plugins["MeanderingProgrammer/render-markdown.nvim"].opts.latex.enabled, false, "render-markdown disables latex")
  assert_eq(plugins["catppuccin/nvim"].opts.auto_integrations, false, "catppuccin disables auto_integrations to avoid vim.pack.get()")
  assert_eq(plugins["catppuccin/nvim"].opts.integrations.mason, true, "catppuccin enables mason integration explicitly")
  assert_eq(plugins["catppuccin/nvim"].opts.integrations.flash, nil, "catppuccin omits removed flash integration")
  local has_quit_group = false
  for _, entry in ipairs(plugins["folke/which-key.nvim"].opts.spec) do
    if entry[1] == "<leader>q" and entry.group == "quit" then
      has_quit_group = true
      break
    end
  end
  assert_true(has_quit_group, "which-key registers <leader>q quit group")
  assert_eq(plugins["folke/persistence.nvim"].event, "BufReadPre", "persistence loads on BufReadPre")
  assert_eq(#plugins["folke/persistence.nvim"].keys, 1, "persistence defines only gs")
  assert_eq(plugins["folke/persistence.nvim"].keys[1][1], "gs", "persistence maps gs")
  assert_eq(plugins["folke/persistence.nvim"].keys[1].desc, "Select session", "persistence gs desc")
end)

print(string.format("\n%d passed, %d failed", passed, failed))
if failed > 0 then
  vim.cmd("cquit 1")
end
