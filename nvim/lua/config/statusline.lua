local M = {}

local MODES = {
  n = "NORMAL",
  no = "OP",
  nov = "OP",
  noV = "OP",
  ["no\22"] = "OP",
  niI = "NORMAL",
  niR = "NORMAL",
  niV = "NORMAL",
  nt = "NORMAL",
  v = "VISUAL",
  vs = "VISUAL",
  V = "V-LINE",
  Vs = "V-LINE",
  ["\22"] = "V-BLOCK",
  ["\22s"] = "V-BLOCK",
  s = "SELECT",
  S = "S-LINE",
  ["\19"] = "S-BLOCK",
  i = "INSERT",
  ic = "INSERT",
  ix = "INSERT",
  R = "REPLACE",
  Rc = "REPLACE",
  Rx = "REPLACE",
  Rv = "V-REPLACE",
  c = "COMMAND",
  cv = "EX",
  ce = "EX",
  r = "PROMPT",
  rm = "MORE",
  ["r?"] = "CONFIRM",
  ["!"] = "SHELL",
  t = "TERMINAL",
}

local function escape(text)
  return (text:gsub("%%", "%%%%"))
end

local function mode_segment()
  local code = vim.api.nvim_get_mode().mode
  return " " .. escape(MODES[code] or code:upper()) .. " "
end

local function git_segment()
  local status = vim.b.gitsigns_status_dict
  if not status or not status.head or status.head == "" then
    return ""
  end
  local parts = { "  " .. escape(status.head) }
  if (status.added or 0) > 0 then
    parts[#parts + 1] = "+" .. status.added
  end
  if (status.changed or 0) > 0 then
    parts[#parts + 1] = "~" .. status.changed
  end
  if (status.removed or 0) > 0 then
    parts[#parts + 1] = "-" .. status.removed
  end
  return table.concat(parts, " ") .. " "
end

local function file_segment()
  local name = vim.api.nvim_buf_get_name(0)
  if name == "" then
    return " [No Name]"
  end
  local rel = escape(vim.fn.fnamemodify(name, ":."))
  local flags = ""
  if vim.bo.modified then
    flags = flags .. " [+]"
  end
  if vim.bo.readonly or not vim.bo.modifiable then
    flags = flags .. " [RO]"
  end
  return " " .. rel .. flags
end

local function diagnostics_segment()
  local counts = vim.diagnostic.count(0)
  local parts = {}
  local err = counts[vim.diagnostic.severity.ERROR] or 0
  local warn = counts[vim.diagnostic.severity.WARN] or 0
  local info = counts[vim.diagnostic.severity.INFO] or 0
  local hint = counts[vim.diagnostic.severity.HINT] or 0
  if err > 0 then
    parts[#parts + 1] = " " .. err
  end
  if warn > 0 then
    parts[#parts + 1] = " " .. warn
  end
  if info > 0 then
    parts[#parts + 1] = " " .. info
  end
  if hint > 0 then
    parts[#parts + 1] = " " .. hint
  end
  if #parts == 0 then
    return ""
  end
  return table.concat(parts, " ") .. "  "
end

local function lsp_segment()
  local clients = vim.lsp.get_clients({ bufnr = 0 })
  if #clients == 0 then
    return ""
  end
  local names = {}
  for _, client in ipairs(clients) do
    names[#names + 1] = escape(client.name)
  end
  return " " .. table.concat(names, ",") .. "  "
end

local function filetype_segment()
  local ft = vim.bo.filetype
  if ft == "" then
    return ""
  end
  return escape(ft) .. "  "
end

function M.render()
  return table.concat({
    "%#StatusLineMode#",
    mode_segment(),
    "%#StatusLine#",
    git_segment(),
    file_segment(),
    "%=",
    diagnostics_segment(),
    lsp_segment(),
    filetype_segment(),
    "%l:%c %P ",
  })
end

function M.setup()
  _G.ConfigStatusline = M.render
  vim.o.statusline = "%!v:lua.ConfigStatusline()"
end

return M
