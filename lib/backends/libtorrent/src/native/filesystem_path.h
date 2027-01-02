#pragma once
#include <filesystem>
#include <string>
#include <stdexcept>

namespace ft {
// Change only the Windows access spelling, never the persisted/logical name.
// Do not resolve links, including parents that callers still need to reject.
inline std::filesystem::path access_path(std::filesystem::path const& path) {
#ifdef _WIN32
  if (path.empty()) return path;
  // absolute() may normalize dot components on Windows. Keep their existing
  // semantics instead: this helper does not extend long-path support to them.
  for (auto const& component : path)
    if (component == L"." || component == L"..") return path;
  auto absolute = std::filesystem::absolute(path);
  absolute.make_preferred();
  auto const& name = absolute.native();
  if (name.compare(0, 4, L"\\\\?\\") == 0 || name.compare(0, 4, L"\\\\.\\") == 0)
    return absolute;
  if (name.compare(0, 2, L"\\\\") == 0)
    return std::filesystem::path(L"\\\\?\\UNC\\" + name.substr(2));
  if (name.size() >= 3 && name[1] == L':' && name[2] == L'\\')
    return std::filesystem::path(L"\\\\?\\" + name);
#endif
  return path;
}
// Ancestor checks use logical paths: MSVC parent_path() on an extended path
// can expose namespace fragments (such as \\?\C:) instead of a volume root.
// This is lexical only; dot components and link ancestors remain observable.
inline std::filesystem::path source_parent(std::filesystem::path path) {
#ifdef _WIN32
  path.make_preferred();
  auto name = path.native();
  if (name.compare(0, 4, L"\\\\?\\") == 0) {
    if (name.size() >= 8 && (name[4] == L'U' || name[4] == L'u')
        && (name[5] == L'N' || name[5] == L'n') && (name[6] == L'C' || name[6] == L'c') && name[7] == L'\\')
      name = L"\\\\" + name.substr(8);
    else if (name.size() >= 7 && name[5] == L':' && name[6] == L'\\')
      name = name.substr(4);
    else throw std::runtime_error("Invalid external source namespace");
    path = std::filesystem::path(name);
  }
  if (!path.is_absolute() || name.compare(0, 4, L"\\\\.\\") == 0)
    throw std::runtime_error("Invalid external source path");
  if (name.compare(0, 2, L"\\\\") == 0) {
    auto const server = name.find(L'\\', 2);
    auto const share = server == std::wstring::npos ? server : name.find(L'\\', server + 1);
    auto const end = share == std::wstring::npos ? name.size() : share;
    if (server == std::wstring::npos || server == 2 || end <= server + 1)
      throw std::runtime_error("Invalid external source UNC volume");
    // The volume is server/share, never the server or namespace alone.
    if (name.find_first_not_of(L'\\', end) == std::wstring::npos) return {};
    auto parent = path.parent_path();
    if (parent.native().size() < end) throw std::runtime_error("Invalid external source parent");
    return parent;
  }
#endif
  auto parent = path.parent_path();
  return parent == path ? std::filesystem::path{} : parent;
}
} // namespace ft
