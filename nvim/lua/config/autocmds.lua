local group = vim.api.nvim_create_augroup("config_core", { clear = true })

-- Highlight yanked text briefly.
vim.api.nvim_create_autocmd("TextYankPost", {
  group = group,
  callback = function()
    vim.hl.on_yank({ timeout = 150 })
  end,
})

-- Reload files changed externally (e.g. by coding agents).
vim.api.nvim_create_autocmd({ "FocusGained", "TermClose", "TermLeave", "BufEnter" }, {
  group = group,
  callback = function()
    if vim.fn.getcmdwintype() == "" then
      vim.cmd("checktime")
    end
  end,
})

-- Keep splits balanced when the terminal window resizes.
vim.api.nvim_create_autocmd("VimResized", {
  group = group,
  callback = function()
    local current_tab = vim.fn.tabpagenr()
    vim.cmd("tabdo wincmd =")
    vim.cmd("tabnext " .. current_tab)
  end,
})

-- Restore cursor to last known position when reopening a file.
vim.api.nvim_create_autocmd("BufReadPost", {
  group = group,
  callback = function(event)
    local exclude = { gitcommit = true, gitrebase = true }
    if exclude[vim.bo[event.buf].filetype] or vim.b[event.buf].config_last_loc then
      return
    end
    vim.b[event.buf].config_last_loc = true
    local win = vim.fn.bufwinid(event.buf)
    if win == -1 then
      return
    end
    local mark = vim.api.nvim_buf_get_mark(event.buf, '"')
    local line_count = vim.api.nvim_buf_line_count(event.buf)
    if mark[1] > 0 and mark[1] <= line_count then
      pcall(vim.api.nvim_win_set_cursor, win, mark)
    end
  end,
})

-- Close utility windows quickly with q.
vim.api.nvim_create_autocmd("FileType", {
  group = group,
  pattern = { "help", "man", "qf", "checkhealth", "lspinfo", "notify", "query" },
  callback = function(event)
    vim.bo[event.buf].buflisted = false
    vim.keymap.set("n", "q", "<cmd>close<cr>", { buffer = event.buf, silent = true, desc = "Close window" })
  end,
})

-- Enable Neovim 0.12 native treesitter highlighting and folds whenever a parser is available.
vim.api.nvim_create_autocmd("FileType", {
  group = group,
  callback = function(event)
    if vim.bo[event.buf].buftype ~= "" then
      return
    end
    if pcall(vim.treesitter.start, event.buf) then
      for _, win in ipairs(vim.fn.win_findbuf(event.buf)) do
        if not vim.wo[win].diff then
          vim.wo[win][0].foldmethod = "expr"
          vim.wo[win][0].foldexpr = "v:lua.vim.treesitter.foldexpr()"
        end
      end
    end
  end,
})

-- Wrap prose filetypes cleanly.
vim.api.nvim_create_autocmd("FileType", {
  group = group,
  pattern = { "markdown", "text", "gitcommit" },
  callback = function()
    vim.opt_local.wrap = true
  end,
})
