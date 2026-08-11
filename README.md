# Redphone

Example config:

```toml
[[channel]]
name = "persistent-announcements"
spot = 1
persistent = true

[[channel]]
name = "general"
spot = 2

[[channel]]
name = "programs"
spot = 3

[[channel]]
name = "files"
spot = 4

[[channel]]
name = "stuff"
spot = 5
```

Example users:

```toml
[[users]]
name = "alice" # login name
password_hash = "$argon2id$v=19$m=19456,t=2,p=1$7/+zZyl7K+uIxiw+Z09C0Q$AmLX0E+fZadI1dT5SUHCNsMUv/dg8w8v6kKjQTRtXi4"
display_name= "Alice" # Display name (can have spaces and so on)
admin = true # or false
```
