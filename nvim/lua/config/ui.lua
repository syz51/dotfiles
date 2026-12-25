-- Native Neovim 0.12+ message/cmdline UI (replaces noice.nvim + nui.nvim).
-- Route messages to the ephemeral "msg" window so cmdheight = 0 stays unobtrusive.
local ok_ui2, ui2 = pcall(require, "vim._core.ui2")
if ok_ui2 and type(ui2.enable) == "function" then
  local msg_opts = { targets = "msg" }
  if vim.fn.has("nvim-0.13") == 1 then
    vim.opt.messagesopt:append("timeout:4000")
  else
    msg_opts.msg = { timeout = 4000 }
  end
  ui2.enable({
    enable = true,
    msg = msg_opts,
  })
end

-- Clean, unobtrusive diagnostics tailored for code reading and quick edits.
vim.diagnostic.config({
  underline = true,
  update_in_insert = false,
  severity_sort = true,
  virtual_text = {
    spacing = 4,
    source = "if_many",
    prefix = "●",
  },
  float = {
    border = "rounded",
    source = "if_many",
  },
  signs = {
    text = {
      [vim.diagnostic.severity.ERROR] = " ",
      [vim.diagnostic.severity.WARN] = " ",
      [vim.diagnostic.severity.HINT] = " ",
      [vim.diagnostic.severity.INFO] = " ",
    },
  },
})
