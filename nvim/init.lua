-- Leader keys must be set before plugins load.
vim.g.mapleader = " "
vim.g.maplocalleader = "\\"

require("config.options")
require("config.ui")
require("config.statusline").setup()
require("config.tabline").setup()
require("config.keymaps")
require("config.autocmds")
require("config.lazy").setup()
require("config.lsp").setup()
