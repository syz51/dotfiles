return {
  {
    "MeanderingProgrammer/render-markdown.nvim",
    ft = { "markdown" },
    dependencies = {
      "nvim-treesitter/nvim-treesitter",
      "nvim-mini/mini.icons",
    },
    opts = {
      file_types = { "markdown" },
      code = { sign = false, width = "block", right_pad = 1 },
      heading = { sign = false },
      latex = { enabled = false },
    },
  },
}
