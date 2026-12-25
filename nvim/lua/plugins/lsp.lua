-- Curated editor-only LSPs and formatters managed by Mason on demand (:MasonSync).
-- System binaries (rust-analyzer, ruff, clangd, shellcheck, gopls) stay on PATH first
-- via PATH = "append" so Mason never duplicates OS toolchains.
local MASON_TOOLS = {
  { pkg = "lua-language-server", bin = "lua-language-server" },
  { pkg = "stylua", bin = "stylua" },
  { pkg = "vtsls", bin = "vtsls" },
  { pkg = "basedpyright", bin = "basedpyright-langserver" },
  { pkg = "taplo", bin = "taplo" },
  { pkg = "bash-language-server", bin = "bash-language-server" },
  { pkg = "prettier", bin = "prettier" },
  { pkg = "shfmt", bin = "shfmt" },
  { pkg = "gopls", bin = "gopls" },
}

return {
  {
    "neovim/nvim-lspconfig",
    event = { "BufReadPre", "BufNewFile" },
    config = function()
      require("config.lsp").enable_available()
    end,
  },
  {
    "folke/lazydev.nvim",
    ft = "lua",
    opts = {
      library = {
        { path = "${3rd}/luv/library", words = { "vim%.uv" } },
        { path = "snacks.nvim", words = { "Snacks" } },
      },
    },
  },
  {
    "mason-org/mason.nvim",
    cmd = { "Mason", "MasonInstall", "MasonUpdate", "MasonUninstall", "MasonLog", "MasonSync" },
    opts = {
      PATH = "append",
      ui = { border = "rounded" },
    },
    config = function(_, opts)
      require("mason").setup(opts)

      vim.api.nvim_create_user_command("MasonSync", function()
        local registry = require("mason-registry")
        registry.refresh(function(success)
          vim.schedule(function()
            if not success then
              vim.notify("MasonSync: failed to refresh Mason registry.", vim.log.levels.WARN)
              return
            end

            local to_install = {}
            local missing = {}
            for _, item in ipairs(MASON_TOOLS) do
              if vim.fn.executable(item.bin) == 0 then
                if registry.has_package(item.pkg) then
                  local pkg = registry.get_package(item.pkg)
                  if not pkg:is_installed() then
                    to_install[#to_install + 1] = pkg
                  end
                else
                  missing[#missing + 1] = item.pkg
                end
              end
            end

            if #missing > 0 then
              vim.notify(
                "MasonSync: unknown registry package(s): " .. table.concat(missing, ", "),
                vim.log.levels.WARN
              )
            end

            if #to_install == 0 then
              if #missing == 0 then
                vim.notify("MasonSync: all curated tools are already available.", vim.log.levels.INFO)
              end
              return
            end

            local remaining = #to_install
            local failed = {}
            for _, pkg in ipairs(to_install) do
              pkg:install():once("closed", function()
                if not pkg:is_installed() then
                  failed[#failed + 1] = pkg.name
                end
                remaining = remaining - 1
                if remaining == 0 then
                  vim.schedule(function()
                    pcall(function()
                      require("lazy").load({ plugins = { "nvim-lspconfig" } })
                    end)
                    local lsp = require("config.lsp")
                    lsp.append_mason_bin()
                    lsp.enable_available()
                    if #failed > 0 then
                      vim.notify(
                        "MasonSync: failed to install " .. table.concat(failed, ", "),
                        vim.log.levels.WARN
                      )
                    else
                      vim.notify("MasonSync: finished installing curated tools.", vim.log.levels.INFO)
                    end
                  end)
                end
              end)
            end
          end)
        end)
      end, { desc = "Install missing curated Mason LSPs and formatters" })
    end,
  },
}
