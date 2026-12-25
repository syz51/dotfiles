local M = {}

-- Explicit, lean LSP server list.
-- System binaries (rust-analyzer, gopls, ruff) always win via PATH-append;
-- Mason fills in editor-only servers without duplicating OS toolchains.
M.servers = {
  rust_analyzer = {
    bin = "rust-analyzer",
    config = {
      settings = {
        ["rust-analyzer"] = {
          cargo = { allFeatures = true },
          check = { command = "clippy" },
        },
      },
    },
  },
  gopls = {
    bin = "gopls",
    config = {
      settings = {
        gopls = {
          gofumpt = true,
          staticcheck = true,
          analyses = { unusedparams = true },
        },
      },
    },
  },
  vtsls = {
    bin = "vtsls",
    config = {},
  },
  ruff = {
    bin = "ruff",
    config = {},
  },
  basedpyright = {
    bin = "basedpyright-langserver",
    config = {
      settings = {
        basedpyright = {
          analysis = {
            typeCheckingMode = "standard",
          },
        },
      },
    },
  },
  lua_ls = {
    bin = "lua-language-server",
    config = {
      settings = {
        Lua = {
          diagnostics = { disable = { "missing-fields" } },
          telemetry = { enable = false },
        },
      },
    },
  },
  taplo = {
    bin = "taplo",
    config = {},
  },
  bashls = {
    bin = "bash-language-server",
    config = {},
  },
}

-- Append Mason's bin directory to the end of PATH so system toolchains always take precedence
-- and mason.nvim itself can stay lazy-loaded until :Mason or :MasonSync is invoked.
function M.append_mason_bin(mason_bin, env)
  env = env or vim.env
  mason_bin = mason_bin or (vim.fn.stdpath("data") .. "/mason/bin")
  if (vim.uv or vim.loop).fs_stat(mason_bin) == nil then
    return false
  end
  local sep = package.config:sub(1, 1) == "\\" and ";" or ":"
  local current = env.PATH or ""
  for entry in string.gmatch(current, "[^" .. sep .. "]+") do
    if entry == mason_bin then
      return false
    end
  end
  env.PATH = current == "" and mason_bin or (current .. sep .. mason_bin)
  return true
end

-- Enable only servers whose executable is currently available on PATH.
function M.enable_available(opts)
  opts = opts or {}
  local is_executable = opts.is_executable or function(bin)
    return vim.fn.executable(bin) == 1
  end
  local configure = opts.configure or vim.lsp.config
  local enable = opts.enable or vim.lsp.enable

  local enabled = {}
  local names = vim.tbl_keys(M.servers)
  table.sort(names)
  for _, name in ipairs(names) do
    local spec = M.servers[name]
    if spec.config and next(spec.config) ~= nil then
      configure(name, spec.config)
    end
    if is_executable(spec.bin) then
      enable(name)
      enabled[#enabled + 1] = name
    end
  end
  return enabled
end

function M.setup()
  M.append_mason_bin()

  local group = vim.api.nvim_create_augroup("config_lsp", { clear = true })
  vim.api.nvim_create_autocmd("LspAttach", {
    group = group,
    callback = function(event)
      local map = function(mode, lhs, rhs, desc)
        vim.keymap.set(mode, lhs, rhs, { buffer = event.buf, desc = "LSP: " .. desc })
      end

      -- Keep Neovim 0.12 native gr* (grr/grn/gra/gri/grt) unshadowed and add ergonomic reader jumps.
      map("n", "gd", vim.lsp.buf.definition, "Go to definition")
      map("n", "gD", vim.lsp.buf.declaration, "Go to declaration")
      map("n", "gI", vim.lsp.buf.implementation, "Implementation")
      map("n", "gy", vim.lsp.buf.type_definition, "Type definition")
      map("n", "K", vim.lsp.buf.hover, "Hover documentation")
      map("n", "<leader>cr", vim.lsp.buf.rename, "Rename symbol")
      map({ "n", "x" }, "<leader>ca", vim.lsp.buf.code_action, "Code action")

      local client = vim.lsp.get_client_by_id(event.data.client_id)
      if client and client:supports_method("textDocument/inlayHint") then
        map("n", "<leader>uh", function()
          local current = vim.lsp.inlay_hint.is_enabled({ bufnr = event.buf })
          vim.lsp.inlay_hint.enable(not current, { bufnr = event.buf })
        end, "Toggle inlay hints")
      end
    end,
  })

  -- nvim-lspconfig invokes M.enable_available() on BufReadPre/BufNewFile once its lsp/*.lua
  -- definitions are on rtp. Keep setup() focused on PATH + LspAttach so startup stays instant.
end

return M
