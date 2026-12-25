return {
  {
    "folke/noice.nvim",
    event = "VeryLazy",
    dependencies = {
      "MunifTanjim/nui.nvim",
    },
    opts = {
      cmdline = {
        enabled = true,
        view = "cmdline_popup",
      },
      messages = {
        enabled = true,
        view = "mini",
        view_error = "mini",
        view_warn = "mini",
        view_history = "messages",
        view_search = "virtualtext",
      },
      popupmenu = {
        enabled = true,
        backend = "nui",
      },
      notify = {
        enabled = true,
        view = "mini",
      },
      lsp = {
        progress = { enabled = false },
        hover = { enabled = false },
        signature = { enabled = false },
        message = { enabled = false },
        override = {
          ["vim.lsp.util.convert_input_to_markdown_lines"] = false,
          ["vim.lsp.util.stylize_markdown"] = false,
          ["cmp.entry.get_documentation"] = false,
        },
      },
      presets = {
        command_palette = true,
        long_message_to_split = true,
      },
      routes = {
        -- Route Neovim 0.12+ msg_show kinds omitted by noice.nvim's defaults;
        -- cap at max_height = 19 so >=20-line output still flows to long_message_to_split.
        {
          filter = {
            event = "msg_show",
            kind = { "bufwrite", "quickfix", "undo", "shell_cmd", "shell_out", "shell_err", "shell_ret" },
            max_height = 19,
          },
          view = "mini",
        },
      },
    },
  },
}
