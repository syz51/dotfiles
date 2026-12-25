return {
  {
    "catppuccin/nvim",
    name = "catppuccin",
    lazy = false,
    priority = 1000,
    opts = {
      flavour = "frappe",
      custom_highlights = function(colors)
        return {
          StatusLineMode = { fg = colors.crust, bg = colors.blue, style = { "bold" } },
        }
      end,
      integrations = {
        blink_cmp = true,
        flash = true,
        gitsigns = true,
        mini = { enabled = true },
        native_lsp = { enabled = true },
        noice = true,
        render_markdown = true,
        snacks = { enabled = true },
        treesitter = true,
        which_key = true,
      },
    },
    config = function(_, opts)
      require("catppuccin").setup(opts)
      vim.cmd.colorscheme("catppuccin-frappe")
    end,
  },
}
