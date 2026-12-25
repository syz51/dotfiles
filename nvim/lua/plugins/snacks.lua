return {
  {
    "folke/snacks.nvim",
    priority = 1000,
    lazy = false,
    opts = {
      bigfile = { enabled = true },
      quickfile = { enabled = true },
      explorer = { enabled = true, replace_netrw = true },
      indent = { enabled = true, animate = { enabled = false } },
      input = { enabled = true },
      picker = {
        enabled = true,
        sources = {
          explorer = {
            auto_close = true,
            jump = { close = true },
            layout = { preset = "default", preview = true },
          },
        },
      },
      terminal = {
        enabled = true,
        win = {
          keys = {
            nav_l = false,
            hide_slash = false,
            hide_underscore = false,
          },
        },
      },
      dashboard = { enabled = false },
      notifier = { enabled = false },
      scroll = { enabled = false },
      statuscolumn = { enabled = false },
      words = { enabled = false },
    },
    keys = {
      -- Files & buffers
      { "<leader><space>", function() Snacks.picker.smart() end, desc = "Smart find files" },
      { "<leader>ff", function() Snacks.picker.files() end, desc = "Find files" },
      { "<leader>fr", function() Snacks.picker.recent() end, desc = "Recent files" },
      { "<leader>fc", function() Snacks.picker.files({ cwd = vim.fn.stdpath("config") }) end, desc = "Find config file" },
      { "<leader>,", function() Snacks.picker.buffers() end, desc = "Buffers" },
      { "<leader>e", function() Snacks.explorer() end, desc = "File explorer" },

      -- Search
      { "<leader>/", function() Snacks.picker.grep() end, desc = "Grep" },
      { "<leader>sw", function() Snacks.picker.grep_word() end, mode = { "n", "x" }, desc = "Grep word/selection" },
      { "<leader>sb", function() Snacks.picker.lines() end, desc = "Buffer lines" },
      { "<leader>sd", function() Snacks.picker.diagnostics() end, desc = "Diagnostics" },
      { "<leader>sD", function() Snacks.picker.diagnostics_buffer() end, desc = "Buffer diagnostics" },
      { "<leader>sh", function() Snacks.picker.help() end, desc = "Help pages" },
      { "<leader>sk", function() Snacks.picker.keymaps() end, desc = "Keymaps" },
      { "<leader>ss", function() Snacks.picker.lsp_symbols() end, desc = "LSP symbols" },
      { "<leader>sS", function() Snacks.picker.lsp_workspace_symbols() end, desc = "LSP workspace symbols" },
      { "<leader>sr", function() Snacks.picker.lsp_references() end, desc = "LSP references" },
      { "<leader>s'", function() Snacks.picker.resume() end, desc = "Resume picker" },

      -- Git inspection
      { "<leader>gs", function() Snacks.picker.git_status() end, desc = "Git status" },
      { "<leader>gd", function() Snacks.picker.git_diff() end, desc = "Git diff (hunks)" },
      { "<leader>gl", function() Snacks.picker.git_log() end, desc = "Git log" },
      { "<leader>gf", function() Snacks.picker.git_log_file() end, desc = "Git file history" },

      -- Terminal
      {
        "<C-Esc>",
        function()
          Snacks.terminal.toggle()
        end,
        mode = { "n", "i", "x", "s", "t" },
        desc = "Toggle terminal",
      },
    },
  },
}
