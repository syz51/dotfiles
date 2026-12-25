local opt = vim.opt

-- Editing & indentation
opt.expandtab = true
opt.shiftwidth = 2
opt.tabstop = 2
opt.softtabstop = 2
opt.shiftround = true
opt.smartindent = true
opt.wrap = false
opt.linebreak = true
opt.virtualedit = "block"

-- UI & reading ergonomics
opt.number = true
opt.relativenumber = true
opt.cursorline = true
opt.signcolumn = "yes"
opt.termguicolors = true
opt.showmode = false
opt.laststatus = 3
opt.cmdheight = 0
opt.pumheight = 12
opt.scrolloff = 6
opt.sidescrolloff = 8
opt.list = true
opt.listchars = { tab = "» ", trail = "·", nbsp = "␣" }
opt.fillchars = { eob = " ", fold = " ", diff = "╱" }
opt.winborder = "rounded"
opt.smoothscroll = true

-- Splits
opt.splitbelow = true
opt.splitright = true
opt.splitkeep = "screen"

-- Search
opt.ignorecase = true
opt.smartcase = true
opt.inccommand = "nosplit"
opt.grepprg = "rg --vimgrep --smart-case"
opt.grepformat = "%f:%l:%c:%m"

-- Persistence & responsiveness
opt.undofile = true
opt.undolevels = 10000
opt.swapfile = false
opt.updatetime = 200
opt.timeoutlen = 300
opt.confirm = true
opt.autoread = true
opt.mouse = "a"

-- Folding (treesitter-backed via autocmds; open all folds by default)
opt.foldlevel = 99
opt.foldlevelstart = 99
opt.foldenable = true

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
  vim.opt.clipboard = "unnamedplus"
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
