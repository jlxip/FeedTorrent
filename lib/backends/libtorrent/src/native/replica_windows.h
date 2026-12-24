#pragma once
#include <windows.h>
#include <aclapi.h>
#include <sddl.h>
#include <array>
#include <filesystem>
#include <memory>
#include <stdexcept>
#include <openssl/crypto.h>
#include <openssl/rand.h>

namespace ft::replica_windows {
struct handle {
  HANDLE value;
  ~handle() { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value); }
  handle(handle const&) = delete;
  handle& operator=(handle const&) = delete;
  explicit handle(HANDLE value = nullptr) : value(value) {}
};
using descriptor = std::unique_ptr<void, decltype(&LocalFree)>;

inline constexpr wchar_t private_sddl[] = L"D:P(A;;FA;;;OW)(A;;FA;;;SY)";

inline bool private_acl(HANDLE file) {
  handle token;
  alignas(TOKEN_USER) unsigned char storage[sizeof(TOKEN_USER) + SECURITY_MAX_SID_SIZE];
  DWORD size = 0;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token.value)
      || !GetTokenInformation(token.value, TokenUser, storage, sizeof(storage), &size)) return false;
  auto user = reinterpret_cast<TOKEN_USER*>(storage)->User.Sid;
  PSID owner = nullptr;
  PACL acl = nullptr;
  PSECURITY_DESCRIPTOR sd = nullptr;
  if (GetSecurityInfo(file, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
        &owner, nullptr, &acl, nullptr, &sd) != ERROR_SUCCESS) return false;
  descriptor cleanup(sd, LocalFree);
  if (!owner || !acl) return false;
  if (!EqualSid(user, owner)) {
    // An elevated build runner can use Administrators as its default owner.
    BOOL member = FALSE;
    if (!IsWellKnownSid(owner, WinBuiltinAdministratorsSid)
        || !CheckTokenMembership(nullptr, owner, &member) || !member) return false;
  }
  SECURITY_DESCRIPTOR_CONTROL control{};
  DWORD revision = 0;
  if (!GetSecurityDescriptorControl(sd, &control, &revision)) return false;
  bool const inherited = !(control & SE_DACL_PROTECTED);
  for (DWORD i = 0; i < acl->AceCount; ++i) {
    void* raw = nullptr;
    if (!GetAce(acl, i, &raw)) return false;
    auto ace = static_cast<ACCESS_ALLOWED_ACE*>(raw);
    if (inherited && (ace->Header.AceFlags & INHERITED_ACE)) continue;
    if (ace->Header.AceType == ACCESS_DENIED_ACE_TYPE) {
      if (inherited) return false;
      continue;
    }
    if (ace->Header.AceType != ACCESS_ALLOWED_ACE_TYPE) return false;
    PSID sid = &ace->SidStart;
    if (!EqualSid(user, sid) && !IsWellKnownSid(sid, WinLocalSystemSid)
        && !EqualSid(owner, sid) && !IsWellKnownSid(sid, WinCreatorOwnerRightsSid)) return false;
  }
  if (!inherited) return true;
  // Copying to another NTFS folder can replace a protected DACL with inherited
  // permissions. Request WRITE_DAC only to repair an inherited ACL. Reopen
  // the checked object itself, keeping the read handle until the key is read.
  handle repair(ReOpenFile(file, READ_CONTROL | WRITE_DAC, FILE_SHARE_READ, 0));
  if (repair.value == INVALID_HANDLE_VALUE) return false;
  PSECURITY_DESCRIPTOR replacement = nullptr;
  if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(
          private_sddl, SDDL_REVISION_1, &replacement, nullptr)) return false;
  descriptor replacement_cleanup(replacement, LocalFree);
  BOOL present = FALSE, defaulted = FALSE;
  PACL dacl = nullptr;
  if (!GetSecurityDescriptorDacl(replacement, &present, &dacl, &defaulted)
      || !present || !dacl) return false;
  return SetSecurityInfo(repair.value, SE_FILE_OBJECT,
      DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
      nullptr, nullptr, dacl, nullptr) == ERROR_SUCCESS;
}

inline void create(std::filesystem::path const& path, std::array<unsigned char, 32>& key) {
  PSECURITY_DESCRIPTOR sd = nullptr;
  if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(
        private_sddl, SDDL_REVISION_1, &sd, nullptr))
    throw std::runtime_error("Cannot protect replica identity");
  descriptor cleanup(sd, LocalFree);
  SECURITY_ATTRIBUTES security{sizeof(SECURITY_ATTRIBUTES), sd, FALSE};
  auto tmp = path;
  tmp += L".tmp-" + std::to_wstring(GetCurrentProcessId());
  {
    handle file(CreateFileW(tmp.c_str(), GENERIC_WRITE, 0, &security, CREATE_NEW,
          FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
    if (file.value == INVALID_HANDLE_VALUE)
      throw std::runtime_error("Cannot create replica identity");
    DWORD written = 0;
    bool ok = RAND_bytes(key.data(), int(key.size())) == 1
      && WriteFile(file.value, key.data(), DWORD(key.size()), &written, nullptr)
      && written == key.size() && FlushFileBuffers(file.value);
    OPENSSL_cleanse(key.data(), key.size());
    if (!ok) {
      CloseHandle(file.value);
      file.value = nullptr;
      DeleteFileW(tmp.c_str());
      throw std::runtime_error("Cannot persist replica identity");
    }
  }
  // Another session may have won the race. Never replace an existing key.
  if (!MoveFileExW(tmp.c_str(), path.c_str(), MOVEFILE_WRITE_THROUGH)) {
    auto error = GetLastError();
    DeleteFileW(tmp.c_str());
    if (error != ERROR_ALREADY_EXISTS && error != ERROR_FILE_EXISTS)
      throw std::runtime_error("Cannot preserve replica identity");
  }
}

inline void read_or_create(std::filesystem::path const& path, std::array<unsigned char, 32>& key) {
  if (GetFileAttributesW(path.c_str()) == INVALID_FILE_ATTRIBUTES && GetLastError() == ERROR_FILE_NOT_FOUND)
    create(path, key);
  handle file(CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr,
        OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
  BY_HANDLE_FILE_INFORMATION info{};
  DWORD count = 0;
  if (file.value == INVALID_HANDLE_VALUE || !GetFileInformationByHandle(file.value, &info)
      || (info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT))
      || info.nNumberOfLinks != 1 || info.nFileSizeHigh || info.nFileSizeLow != key.size()
      || !private_acl(file.value)
      || !ReadFile(file.value, key.data(), DWORD(key.size()), &count, nullptr) || count != key.size()) {
    OPENSSL_cleanse(key.data(), key.size());
    throw std::runtime_error("Invalid or insecure replica identity");
  }
}
} // namespace ft::replica_windows
