# Device sync protocol
Each device exchanges versioned records with stable identifiers. Tombstones propagate deletions. Never synchronize the live SQLite database through a shared filesystem.
