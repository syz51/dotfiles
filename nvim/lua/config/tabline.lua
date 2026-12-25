local M = {}

local function escape(text)
  return (text:gsub("%%", "%%%%"))
end

local function buffer_label(name, duplicate_tails)
  if name == "" then
    return "[No Name]"
  end
  local tail = vim.fn.fnamemodify(name, ":t")
  if duplicate_tails[tail] then
    local parent = vim.fn.fnamemodify(name, ":h:t")
    if parent ~= "" and parent ~= "." then
      return parent .. "/" .. tail
    end
  end
  return tail
end

function M.click(bufnr)
  if bufnr and vim.api.nvim_buf_is_valid(bufnr) then
    vim.api.nvim_set_current_buf(bufnr)
  end
end

function M.render()
  local current = vim.api.nvim_get_current_buf()
  local buffers = vim.fn.getbufinfo({ buflisted = 1 })
  table.sort(buffers, function(a, b)
    return a.bufnr < b.bufnr
  end)

  local tail_counts = {}
  local duplicate_tails = {}
  for _, buf in ipairs(buffers) do
    if buf.name ~= "" then
      local tail = vim.fn.fnamemodify(buf.name, ":t")
      tail_counts[tail] = (tail_counts[tail] or 0) + 1
      if tail_counts[tail] > 1 then
        duplicate_tails[tail] = true
      end
    end
  end

  local parts = {}
  for _, buf in ipairs(buffers) do
    local hl = buf.bufnr == current and "%#TabLineSel#" or "%#TabLine#"
    local label = escape(buffer_label(buf.name, duplicate_tails))
    local modified = buf.changed == 1 and " ●" or ""
    parts[#parts + 1] = string.format("%s%%%d@v:lua.ConfigTablineClick@ %s%s %%X", hl, buf.bufnr, label, modified)
  end

  local count = #buffers
  local summary = string.format(" %d %s ", count, count == 1 and "buf" or "bufs")
  local tab_count = #vim.api.nvim_list_tabpages()
  if tab_count > 1 then
    local current_tab = vim.fn.tabpagenr()
    summary = string.format(" Tab %d/%d ·%s", current_tab, tab_count, summary)
  end

  parts[#parts + 1] = "%#TabLineFill#%="
  parts[#parts + 1] = "%#StatusLine#" .. summary

  return table.concat(parts)
end

function M.setup()
  _G.ConfigTabline = M.render
  _G.ConfigTablineClick = M.click
  vim.o.showtabline = 2
  vim.o.tabline = "%!v:lua.ConfigTabline()"
end

return M
