local o = vim.o

-- Editing & indentation
o.expandtab = true
o.shiftwidth = 2
o.tabstop = 2
o.softtabstop = 2
o.shiftround = true
o.smartindent = true
o.wrap = false
o.linebreak = true
o.virtualedit = "block"

-- UI & reading ergonomics
o.number = true
o.relativenumber = true
o.cursorline = true
o.signcolumn = "yes"
o.termguicolors = true
o.showmode = false
o.laststatus = 3
o.cmdheight = 0
o.pumheight = 12
o.scrolloff = 6
o.sidescrolloff = 8
o.list = true
vim.opt.listchars = { tab = "» ", trail = "·", nbsp = "␣" }
vim.opt.fillchars = { eob = " ", fold = " ", diff = "╱" }
o.winborder = "rounded"
o.smoothscroll = true

-- Splits
o.splitbelow = true
o.splitright = true
o.splitkeep = "screen"

-- Search
o.ignorecase = true
o.smartcase = true
o.inccommand = "nosplit"
o.grepprg = "rg --vimgrep --smart-case"
o.grepformat = "%f:%l:%c:%m"

-- Persistence & responsiveness
o.undofile = true
o.undolevels = 10000
o.swapfile = false
o.updatetime = 200
o.timeoutlen = 300
o.confirm = true
o.autoread = true
o.mouse = "a"

-- Folding (treesitter-backed via autocmds; open all folds by default)
o.foldlevel = 99
o.foldlevelstart = 99
o.foldenable = true

-- Clipboard: system clipboard locally, write-only OSC 52 over SSH to avoid blocking paste reads.
local M = {}

function M.setup_clipboard(env)
  env = env or vim.env
  if (env.SSH_CONNECTION or "") ~= "" or (env.SSH_TTY or "") ~= "" then
    local copy = require("vim.ui.clipboard.osc52").copy("+")
    local clipboard = { name = "OSC 52", copy = {}, paste = {}, cache_enabled = 0 }
    for _, register in ipairs({ "+", "*" }) do
      local cached = { { "" }, "v" }
      clipboard.copy[register] = function(lines, regtype)
        cached = { lines, regtype }
        copy(lines)
      end
      clipboard.paste[register] = function()
        return cached
      end
    end
    vim.g.clipboard = clipboard
  end
  vim.o.clipboard = "unnamedplus"
end

M.setup_clipboard()

-- Disable unused legacy remote-plugin providers (silences :checkhealth warnings and skips provider probes).
vim.g.loaded_node_provider = 0
vim.g.loaded_perl_provider = 0
vim.g.loaded_python3_provider = 0
vim.g.loaded_ruby_provider = 0

-- Extra filetypes
vim.filetype.add({
  extension = {
    templ = "templ",
  },
})

return M
