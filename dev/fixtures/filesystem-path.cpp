#include "lib/backends/libtorrent/src/native/filesystem_path.h"
#include <fstream>
#include <iostream>
#include <stdexcept>
#include <vector>

namespace fs = std::filesystem;
static void check(bool result, char const* message) {
  if (!result) throw std::runtime_error(message);
}
static std::vector<fs::path> parents(fs::path const& source) {
  std::vector<fs::path> result;
  for (auto p = ft::source_parent(source); !p.empty(); p = ft::source_parent(p)) {
    check(result.size() < 128, "ancestor loop did not terminate");
    result.push_back(p);
  }
  return result;
}
int main(int argc, char** argv) {
  try {
    check(argc == 2, "Pass an owned empty temporary directory");
    auto root = fs::u8path(argv[1]);
    check(fs::is_directory(root) && fs::is_empty(root), "Expected empty temporary directory");
#ifdef _WIN32
    check(ft::access_path(fs::path(L"C:\\folder\\file")) == fs::path(L"\\\\?\\C:\\folder\\file"), "drive path");
    check(ft::access_path(fs::path(L"\\\\server\\share\\file")) == fs::path(L"\\\\?\\UNC\\server\\share\\file"), "UNC path");
    for (auto const* name : {L"\\\\?\\C:\\folder\\file", L"\\\\?\\UNC\\server\\share\\file"})
      check(ft::access_path(fs::path(name)) == fs::path(name), "extended path unchanged");
    for (auto const* name : {L"C:\\folder\\..\\file", L"C:\\folder\\.\\file", L"folder\\..\\file", L".\\file"})
      check(ft::access_path(fs::path(name)) == fs::path(name), "dot spelling unchanged");
    for (auto const* name : {L"C:\\folder\\file", L"\\\\?\\C:\\folder\\file"})
      check(parents(fs::path(name)) == std::vector<fs::path>{L"C:\\folder", L"C:\\"}, "drive ancestors include root only once");
    for (auto const* name : {L"\\\\server\\share\\folder\\file", L"\\\\?\\UNC\\server\\share\\folder\\file"})
      check(parents(fs::path(name)) == std::vector<fs::path>{L"\\\\server\\share\\folder", L"\\\\server\\share"}, "UNC ancestors stop at share");
    for (auto const* name : {L"\\\\server\\share", L"\\\\server\\share\\", L"\\\\?\\UNC\\server\\share\\", L"C:\\", L"\\\\?\\C:\\"})
      check(parents(fs::path(name)).empty(), "volume has no checked parent");
    check(parents(fs::path(L"C:\\link\\..\\file")) == std::vector<fs::path>{L"C:\\link\\..", L"C:\\link", L"C:\\"}, "dot ancestors remain observable");
    for (auto const* name : {L"\\\\server", L"\\\\server\\", L"\\\\?\\C:", L"\\\\?\\UNC\\server", L"\\\\.\\device"}) {
      bool rejected = false;
      try { (void)parents(fs::path(name)); } catch (std::runtime_error const&) { rejected = true; }
      check(rejected, "invalid volume must fail closed");
    }
#else
    check(ft::access_path(fs::path("/folder/../file")) == fs::path("/folder/../file"), "Unix path unchanged");
    check(ft::access_path(fs::path("relative/file")) == fs::path("relative/file"), "Unix relative path unchanged");
#endif
    auto const original = root / fs::u8path(u8"Vídeos-資料");
    fs::create_directory(ft::access_path(original));
    auto const source = original / std::string(250, 'x');
    auto const spelling = source.u8string();
    auto const access = ft::access_path(source);
    { std::ofstream out(access, std::ios::binary); out << "expected bytes"; check(bool(out), "create source"); }
    check(source.u8string() == spelling, "logical path changed");
    check(fs::is_regular_file(fs::symlink_status(access)), "long source is regular");
    std::ifstream input(access, std::ios::binary);
    std::string bytes((std::istreambuf_iterator<char>(input)), std::istreambuf_iterator<char>());
    check(bytes == "expected bytes", "long source contents");
    auto const logical_parents = parents(source);
    check(!logical_parents.empty() && logical_parents.back() == source.root_path(), "local walk reaches root");
    check(parents(access) == logical_parents, "extended and logical ancestor walks differ");
    for (auto const& spelling : {source, access}) {
      for (auto const& parent : parents(spelling)) {
        auto const status = fs::symlink_status(ft::access_path(parent));
        check(fs::is_directory(status) || fs::is_symlink(status), "real ancestor is missing");
      }
    }
    auto const previous = fs::current_path();
    fs::current_path(root);
    auto const relative = original.filename() / source.filename();
    check(fs::is_regular_file(fs::symlink_status(ft::access_path(relative))), "relative source");
    fs::current_path(previous);
    // A real symlink may require Windows developer mode; the fixture runner can
    // additionally supply a junction without changing host policy.
    std::error_code ec;
    auto const link = root / "link";
    fs::create_directory_symlink(ft::access_path(original), ft::access_path(link), ec);
    if (!ec) {
      check(fs::is_symlink(fs::symlink_status(ft::access_path(link))), "link was resolved by conversion");
      bool observed = false;
      for (auto const& parent : parents(link / "file"))
        observed |= fs::is_symlink(fs::symlink_status(ft::access_path(parent)));
      check(observed, "ancestor walk omitted link");
    }
    else std::cout << "SKIP symlink creation: " << ec.message() << '\n';
    std::cout << "PASS filesystem path contracts\n";
  } catch (std::exception const& error) {
    std::cerr << error.what() << '\n'; return 1;
  }
}
