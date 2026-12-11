// Muse Chat — SATU-SATUNYA tempat konfigurasi Supabase.
// Hanya URL project + anon/publishable key + kunci publik VAPID (aman untuk klien; akses data tetap dijaga RLS + RPC bertoken).
// JANGAN PERNAH menaruh service_role / secret key di sini atau di berkas mana pun di repo.
window.MUSE_CHAT_CONFIG = {
  SUPABASE_URL: 'https://yqxaodeylssumlqkfhpy.supabase.co',
  SUPABASE_ANON_KEY: 'sb_publishable_DNvdwVukSzWMjLNwLyPJEQ_72bgbd8z',
  // Kunci PUBLIK VAPID untuk notifikasi push (private key-nya hanya di secret Edge Function `push`).
  // Kosongkan ('') untuk menyembunyikan fitur push.
  VAPID_PUBLIC_KEY: 'BHzDje5pDpiF-l37fC3jXyAQ7O3yUmn5xOBB1J8ZYZcymGb-nrEqdRX_b9ddDfuYVQL3GfjHHz7qYOsavJvQ7SE',
};
