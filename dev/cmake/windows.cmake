# libtorrent replaces OpenSSL's trust store with Windows ROOT. Add the
# explicitly configured CA file to that store without changing Windows.
function(feedtorrent_windows_ca)
  get_target_property(sources torrent-rasterbar SOURCES)
  foreach(source IN LISTS sources)
    if(source MATCHES "(^|/)session_impl\\.cpp$")
      get_filename_component(original "${source}" ABSOLUTE BASE_DIR "${CMAKE_CURRENT_SOURCE_DIR}")
      file(SHA256 "${original}" source_sha)
      if(NOT source_sha STREQUAL "84f4c036db5ee1f0cd3bade570276af4d033060ee877c9f9dfcb45bfeb92bd30")
        message(FATAL_ERROR "Review FeedTorrent Windows trust store before upgrading libtorrent")
      endif()
      file(READ "${original}" content)
      string(REPLACE "SSL_CTX_set_cert_store(ssl_ctx, store);" [=[if (store)
        {
          SSL_CTX_set_cert_store(ssl_ctx, store);
          if (auto const* path = std::getenv("SSL_CERT_FILE"); path && *path)
          {
            m_ssl_ctx.load_verify_file(path, ec);
            ec.clear();
          }
        }]=] content "${content}")
      set(generated "${CMAKE_CURRENT_BINARY_DIR}/feedtorrent-session_impl.cpp")
      file(CONFIGURE OUTPUT "${generated}" CONTENT "#include <cstdlib>\n${content}" @ONLY)
      list(REMOVE_ITEM sources "${source}")
      list(APPEND sources "${generated}")
      set_property(TARGET torrent-rasterbar PROPERTY SOURCES "${sources}")
      set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS "${original}")
      return()
    endif()
  endforeach()
  message(FATAL_ERROR "Missing pinned session source")
endfunction()
cmake_language(DEFER CALL feedtorrent_windows_ca)

# Export the actual Release interface and installed filenames to CXX.
function(feedtorrent_windows)
  if(NOT static_runtime OR BUILD_SHARED_LIBS OR NOT webtorrent OR NOT OPENSSL_USE_STATIC_LIBS)
    message(FATAL_ERROR "Windows requires static libtorrent, WebRTC, CRT and OpenSSL")
  endif()
  set(interface "include=${Boost_INCLUDE_DIR}\ninclude=${OPENSSL_INCLUDE_DIR}\n")
  string(APPEND interface "define=$<JOIN:$<TARGET_PROPERTY:torrent-rasterbar,INTERFACE_COMPILE_DEFINITIONS>,\ndefine=>\n")
  foreach(lib torrent-rasterbar datachannel-static juice-static usrsctp)
    set_property(TARGET ${lib} PROPERTY MSVC_RUNTIME_LIBRARY MultiThreaded)
    string(APPEND interface "archive=$<TARGET_FILE_NAME:${lib}>\n")
  endforeach()
  foreach(lib SSL Crypto)
    string(APPEND interface "tls=$<TARGET_FILE:OpenSSL::${lib}>\n")
  endforeach()
  file(GENERATE OUTPUT "${CMAKE_CURRENT_BINARY_DIR}/msvc-interface.txt"
    CONTENT "${interface}" TARGET torrent-rasterbar)
  install(FILES "${CMAKE_CURRENT_BINARY_DIR}/msvc-interface.txt" DESTINATION lib)
endfunction()
cmake_language(DEFER CALL feedtorrent_windows)
