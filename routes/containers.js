const express = require('express');
const Docker = require('dockerode');
const fs = require('fs').promises;
const path = require('path');
const yaml = require('js-yaml');
const crypto = require('crypto');
const { execSync } = require('child_process');

// SSH Keys directory - stores private keys for users to download
const SSH_KEYS_DIR = process.env.SSH_KEYS_DIR || '/app/data/ssh-keys';

// Resource configuration (replaces hardcoded values)
const resourceConfig = require('../config/resources');
// Runtime configuration for Docker/Kubernetes mode
const runtimeConfig = require('../config/runtime');

const router = express.Router();

// Conditional Docker client - only initialize if in Docker mode
let docker = null;
if (runtimeConfig.isDocker()) {
    docker = new Docker({ socketPath: runtimeConfig.docker.socketPath });
}

// K8s container service - only load if in K8s mode
let k8sContainers = null;
if (runtimeConfig.isKubernetes()) {
    k8sContainers = require('../services/k8s-containers');
    console.log('[containers] Running in Kubernetes mode');
} else {
    console.log('[containers] Running in Docker mode');
}

// Constants - now using config
const STUDENT_IMAGE = resourceConfig.defaults.image;
const MAIN_NETWORK = 'hydra_students_net';
const CODE_SERVER_PORT = 8443;
const JUPYTER_PORT = 8888;
const RESERVED_PORTS = [22, CODE_SERVER_PORT, JUPYTER_PORT, 8080, 9001, 2375, 5432];
const RESERVED_ENDPOINTS = ['vscode', 'jupyter', 'jenkins', 'supervisor'];
const TRAEFIK_DYNAMIC_DIR = process.env.TRAEFIK_DYNAMIC_DIR || '/etc/traefik/dynamic';

// Shared read-only directory for course materials, downloads, etc.
// Students can view/download but cannot modify files on the host
// Set SHARED_DIR_ENABLED=false to disable in dev environments
const SHARED_DIR = process.env.SHARED_DIR || '/srv/shared';
const SHARED_MOUNT_TARGET = '/shared';
const SHARED_DIR_ENABLED = process.env.SHARED_DIR_ENABLED !== 'false';

// Helper to check if shared directory should be mounted
function shouldMountSharedDir() {
    if (!SHARED_DIR_ENABLED) {
        return false;
    }
    const fsSync = require('fs');
    try {
        return fsSync.existsSync(SHARED_DIR);
    } catch (err) {
        return false;
    }
}

// Helper to ensure shared directory exists (best effort)
async function ensureSharedDir() {
    const fsSync = require('fs');
    try {
        if (!fsSync.existsSync(SHARED_DIR)) {
            fsSync.mkdirSync(SHARED_DIR, { recursive: true, mode: 0o755 });
            console.log(`[containers] Created shared directory: ${SHARED_DIR}`);
        }
    } catch (err) {
        console.warn(`[containers] Could not create shared directory ${SHARED_DIR}:`, err.message);
    }
}

// Helper to pull Docker images
async function pullImage(img) {
    return new Promise((resolve, reject) => {
        docker.pull(img, (err, stream) => {
            if (err) return reject(err);
            docker.modem.followProgress(stream, (err2) => (err2 ? reject(err2) : resolve()));
        });
    });
}

// Helper to check if image exists locally
async function imageExists(imageName) {
    try {
        const image = docker.getImage(imageName);
        await image.inspect();
        return true;
    } catch (err) {
        if (err.statusCode === 404) {
            return false;
        }
        throw err;
    }
}

// Helper to ensure volume exists
async function ensureVolume(volumeName, username) {
    try {
        const vol = docker.getVolume(volumeName);
        await vol.inspect();
    } catch {
        await docker.createVolume({
            Name: volumeName,
            Labels: {
                'hydra.managed_by': 'hydra-saml-auth',
                'hydra.owner': username
            }
        });
    }
}

// Helper to ensure network exists
async function ensureNetwork(networkName) {
    try {
        const net = docker.getNetwork(networkName);
        await net.inspect();
    } catch {
        await docker.createNetwork({
            Name: networkName,
            Driver: 'bridge',
            Attachable: true
        });
    }
}

// Helper to ensure SSH keys directory exists
async function ensureSSHKeysDir() {
    try {
        await fs.mkdir(SSH_KEYS_DIR, { recursive: true, mode: 0o700 });
    } catch (err) {
        if (err.code !== 'EEXIST') throw err;
    }
}

// Generate SSH key pair for a user
async function generateSSHKeys(username) {
    await ensureSSHKeysDir();

    const privateKeyPath = path.join(SSH_KEYS_DIR, `${username}_id_ed25519`);
    const publicKeyPath = `${privateKeyPath}.pub`;

    // Check if keys already exist
    try {
        await fs.access(privateKeyPath);
        const publicKey = await fs.readFile(publicKeyPath, 'utf8');
        return { publicKey: publicKey.trim(), keyExists: true };
    } catch {
        // Keys don't exist, generate new ones
    }

    // Generate Ed25519 key pair using ssh-keygen
    try {
        execSync(`ssh-keygen -t ed25519 -f "${privateKeyPath}" -N "" -C "${username}@hydra.newpaltz.edu"`, {
            stdio: 'pipe'
        });

        const publicKey = await fs.readFile(publicKeyPath, 'utf8');
        console.log(`[containers] Generated SSH keys for ${username}`);

        return { publicKey: publicKey.trim(), keyExists: false };
    } catch (err) {
        console.error(`[containers] Failed to generate SSH keys for ${username}:`, err);
        throw new Error('Failed to generate SSH keys');
    }
}

// Get SSH private key for download
async function getSSHPrivateKey(username) {
    const privateKeyPath = path.join(SSH_KEYS_DIR, `${username}_id_ed25519`);
    try {
        return await fs.readFile(privateKeyPath, 'utf8');
    } catch {
        return null;
    }
}

// Get SSH public key
async function getSSHPublicKey(username) {
    const publicKeyPath = path.join(SSH_KEYS_DIR, `${username}_id_ed25519.pub`);
    try {
        return (await fs.readFile(publicKeyPath, 'utf8')).trim();
    } catch {
        return null;
    }
}

// SSHPiper configuration directory
const SSHPIPER_CONFIG_DIR = process.env.SSHPIPER_CONFIG_DIR || '/app/sshpiper/config';
const SSHPIPER_PORT = 2222;

// Create sshpiper upstream config for a user
// node: 'hydra' (default), 'chimera', or 'cerberus'
// sshPort: external SSH port (only needed for remote nodes)
async function createSSHPiperConfig(username, node = 'hydra', sshPort = null) {
    const containerName = `student-${username}`;
    const userDir = path.join(SSHPIPER_CONFIG_DIR, username);

    // Determine upstream target based on node
    // Container SSH user is always 'student' — use student@ prefix
    let upstreamTarget;
    if (node === 'hydra' || !node) {
        // Local container - use Docker network name
        upstreamTarget = `student@${containerName}:22`;
    } else {
        // Remote node - use node hostname and exposed port
        const nodeConfig = resourceConfig.nodes[node];
        const nodeHost = nodeConfig?.host || node;
        upstreamTarget = `student@${nodeHost}:${sshPort || 22}`;
    }

    try {
        // Create user directory
        await fs.mkdir(userDir, { recursive: true, mode: 0o755 });

        // Create sshpiper_upstream file - points to container's SSH port
        await fs.writeFile(
            path.join(userDir, 'sshpiper_upstream'),
            `${upstreamTarget}\n`,
            { mode: 0o644 }
        );
        console.log(`[sshpiper] Upstream for ${username}: ${upstreamTarget}`);

        // Copy private key as id_rsa — sshpiper workingdir plugin hardcodes this filename
        const privateKeyPath = path.join(SSH_KEYS_DIR, `${username}_id_ed25519`);
        const piperKeyPath = path.join(userDir, 'id_rsa');
        try {
            const privateKey = await fs.readFile(privateKeyPath, 'utf8');
            await fs.writeFile(piperKeyPath, privateKey, { mode: 0o644 });
        } catch (err) {
            console.warn(`[sshpiper] Could not copy private key for ${username}:`, err.message);
        }

        // Copy public key as authorized_keys (for user auth to sshpiper)
        const publicKeyPath = path.join(SSH_KEYS_DIR, `${username}_id_ed25519.pub`);
        const authorizedKeysPath = path.join(userDir, 'authorized_keys');
        try {
            const publicKey = await fs.readFile(publicKeyPath, 'utf8');
            await fs.writeFile(authorizedKeysPath, publicKey, { mode: 0o644 });
        } catch (err) {
            console.warn(`[sshpiper] Could not copy public key for ${username}:`, err.message);
        }

        console.log(`[sshpiper] Created config for ${username}`);
    } catch (err) {
        console.error(`[sshpiper] Failed to create config for ${username}:`, err);
    }
}

// Remove sshpiper config for a user
async function removeSSHPiperConfig(username) {
    const userDir = path.join(SSHPIPER_CONFIG_DIR, username);
    try {
        await fs.rm(userDir, { recursive: true, force: true });
        console.log(`[sshpiper] Removed config for ${username}`);
    } catch (err) {
        console.warn(`[sshpiper] Could not remove config for ${username}:`, err.message);
    }
}

// Helper to get student's container (works in both Docker and K8s mode)
async function getStudentContainer(username) {
    const containerName = `student-${username}`;

    // Kubernetes mode - use K8s container service
    if (runtimeConfig.isKubernetes()) {
        try {
            const status = await k8sContainers.getContainerStatus(username);
            if (!status.exists) {
                return null;
            }
            // Return a compatible structure for K8s
            return {
                container: null, // No Docker container object in K8s mode
                info: {
                    Name: `/${containerName}`,
                    State: {
                        Status: status.status,
                        Running: status.running
                    },
                    NetworkSettings: {
                        IPAddress: status.ip || ''
                    },
                    Config: {
                        Labels: {
                            'hydra.owner': username
                        }
                    }
                },
                k8sStatus: status
            };
        } catch (err) {
            console.error(`[K8s] Error getting container status for ${username}:`, err.message);
            return null;
        }
    }

    // Docker mode - use Docker API
    try {
        const container = docker.getContainer(containerName);
        const info = await container.inspect();
        return { container, info };
    } catch (err) {
        if (err.statusCode === 404) {
            return null;
        }
        throw err;
    }
}

// Write routes to Traefik dynamic config file
async function writeTraefikConfig(username, routes) {
    const filePath = path.join(TRAEFIK_DYNAMIC_DIR, `student-${username}.yaml`);

    const config = {
        http: {
            routers: {},
            services: {},
            middlewares: {}
        }
    };

    // Add auth middleware (shared)
    const authMiddlewareName = `student-${username}-auth`;
    config.http.middlewares[authMiddlewareName] = {
        forwardAuth: {
            address: 'http://host.docker.internal:6969/auth/verify',
            trustForwardHeader: true
        }
    };

    for (const route of routes) {
        const routerName = `student-${username}-${route.endpoint}`;
        const basePath = `/students/${username}/${route.endpoint}`;

        // Router
        config.http.routers[routerName] = {
            entryPoints: ['web'],
            rule: `PathPrefix(\`${basePath}\`)`,
            service: routerName,
            middlewares: route.endpoint === 'jupyter'
                ? [authMiddlewareName]
                : [authMiddlewareName, `${routerName}-strip`]
        };

        // Service - point to student container
        config.http.services[routerName] = {
            loadBalancer: {
                servers: [{ url: `http://student-${username}:${route.port}` }]
            }
        };

        // Strip prefix middleware (not for jupyter)
        if (route.endpoint !== 'jupyter') {
            config.http.middlewares[`${routerName}-strip`] = {
                stripPrefix: {
                    prefixes: [basePath]
                }
            };
        }
    }

    await fs.writeFile(filePath, yaml.dump(config), 'utf8');
}

// Delete Traefik config file
async function deleteTraefikConfig(username) {
    const filePath = path.join(TRAEFIK_DYNAMIC_DIR, `student-${username}.yaml`);
    try {
        await fs.unlink(filePath);
    } catch (e) {
        // Ignore if file doesn't exist
    }
}

// Initialize/Create student mega container
// POST /dashboard/api/containers/init
router.post('/init', async (req, res) => {
    try {
        if (!req.isAuthenticated?.() || !req.user?.email) {
            return res.status(401).json({ success: false, message: 'Not authenticated' });
        }

        const username = String(req.user.email).split('@')[0];
        const host = process.env.HOSTNAME || 'hydra.newpaltz.edu';
        const publicBase = (process.env.PUBLIC_STUDENTS_BASE || `https://${host}/students`).replace(/\/$/, '');

        // ========== KUBERNETES MODE ==========
        if (runtimeConfig.isKubernetes()) {
            // Check if container already exists
            const status = await k8sContainers.getContainerStatus(username);
            if (status.exists) {
                return res.json({
                    success: true,
                    message: 'Container already exists',
                    name: `student-${username}`,
                    state: status.status
                });
            }

            // Fetch user quota for approval flags
            const { getOrCreateUserQuota } = require('../services/db-init');
            const quota = await getOrCreateUserQuota(username, req.user.email);

            // Create container using K8s service
            const result = await k8sContainers.initContainer(username, req.user.email, {
                preset: req.body.preset || 'conservative',
                target_node: req.body.target_node || 'hydra',
                storage_gb: req.body.storage_gb || resourceConfig.defaults.storage_gb,
                memory_mb: req.body.memory_mb || resourceConfig.defaults.memory_mb,
                cpus: req.body.cpus || resourceConfig.defaults.cpus,
                gpu_count: req.body.gpu_count || 0,
                jupyter_approved: !!quota.jupyter_execution_approved,
                jenkins_approved: true
            });

            // Start approved services (supervisor autostart=false for jupyter and jenkins)
            let jupyterStarted = false;
            let jenkinsStarted = false;
            try {
                if (quota.jupyter_execution_approved) {
                    await k8sContainers.controlService(username, 'jupyter', 'start');
                    jupyterStarted = true;
                }
                // Jenkins is always available — auto-start on init
                await k8sContainers.controlService(username, 'jenkins', 'start');
                jenkinsStarted = true;
            } catch (err) {
                console.log(`[containers] Could not auto-start services for ${username}:`, err.message);
            }

            return res.json({
                success: true,
                name: result.name,
                vscodeUrl: `${publicBase}/${username}/vscode/`,
                jupyterUrl: `${publicBase}/${username}/jupyter/`,
                jenkinsUrl: `${publicBase}/${username}/jenkins/`,
                jupyterStarted,
                jenkinsStarted,
                password: result.password // Only returned on first creation
            });
        }

        // ========== DOCKER MODE ==========
        const containerName = `student-${username}`;
        const volumeName = `hydra-vol-${username}`;
        const studentNetworkName = `hydra-student-${username}`;

        // Check if container already exists
        const existing = await getStudentContainer(username);
        if (existing) {
            return res.json({
                success: true,
                message: 'Container already exists',
                name: containerName,
                state: existing.info.State.Status
            });
        }

        // Ensure networks exist
        await ensureNetwork(MAIN_NETWORK);
        await ensureNetwork(studentNetworkName);

        // Ensure volume exists
        await ensureVolume(volumeName, username);

        // Try to ensure shared directory exists (best effort)
        await ensureSharedDir();

        // Default routes for code-server and jupyter
        const defaultRoutes = [
            { endpoint: 'vscode', port: CODE_SERVER_PORT },
            { endpoint: 'jupyter', port: JUPYTER_PORT }
        ];

        // Base labels (no Traefik labels - using file provider instead)
        const labels = {
            'hydra.managed_by': 'hydra-saml-auth',
            'hydra.owner': username,
            'hydra.ownerEmail': req.user.email,
            'hydra.port_routes': JSON.stringify(defaultRoutes),
            'hydra.created_at': new Date().toISOString()
        };

        // Check if image exists locally, if not try to pull it
        const imagePresent = await imageExists(STUDENT_IMAGE);
        if (!imagePresent) {
            try {
                await pullImage(STUDENT_IMAGE);
            } catch (err) {
                console.error('[containers] Failed to pull student image:', err);
                return res.status(500).json({
                    success: false,
                    message: 'Student container image not found. Please build it locally with: docker build -t hydra-student-container:latest .'
                });
            }
        }

        // Build mounts array - shared dir is optional
        const mounts = [
            {
                Type: 'volume',
                Source: volumeName,
                Target: '/home/student'
            }
        ];

        // Only add shared mount if enabled and directory exists
        if (shouldMountSharedDir()) {
            mounts.push({
                Type: 'bind',
                Source: SHARED_DIR,
                Target: SHARED_MOUNT_TARGET,
                ReadOnly: true
            });
        }

        // Generate SSH keys for the user
        const { publicKey: sshPublicKey } = await generateSSHKeys(username);

        // Calculate SSH port (base 22000 + hash of username for consistency)
        const usernameHash = crypto.createHash('md5').update(username).digest('hex');
        const sshPort = 22000 + (parseInt(usernameHash.substring(0, 4), 16) % 10000);

        // Update labels with SSH port
        labels['hydra.ssh_port'] = String(sshPort);

        // Create container
        const container = await docker.createContainer({
            name: containerName,
            Hostname: containerName,
            Image: STUDENT_IMAGE,
            Labels: labels,
            Env: [
                `USERNAME=${username}`,
                `HOME=/home/student`,
                `SSH_PUBLIC_KEY=${sshPublicKey}`
            ],
            ExposedPorts: {
                '22/tcp': {}
            },
            HostConfig: {
                NetworkMode: MAIN_NETWORK,
                RestartPolicy: { Name: 'unless-stopped' },
                Mounts: mounts,
                Memory: resourceConfig.memoryToBytes(resourceConfig.defaults.memory_gb),
                NanoCpus: resourceConfig.cpusToNanoCpus(resourceConfig.defaults.cpus),
                // SECURITY WARNING: Privileged mode allows container escape!
                // This is a CRITICAL SECURITY VULNERABILITY - see docs/SECURITY_VULNERABILITIES.md
                // TODO: Replace with Sysbox, gVisor, or rootless Docker for safe nested containers
                // For now, only enable if DOCKER_IN_DOCKER_ENABLED=true
                Privileged: process.env.DOCKER_IN_DOCKER_ENABLED === 'true',
                // Add PID limit to prevent fork bombs
                PidsLimit: 512,
                PortBindings: {
                    '22/tcp': [{ HostPort: String(sshPort) }]
                }
            }
        });

        // Connect to student network
        const studentNet = docker.getNetwork(studentNetworkName);
        await studentNet.connect({ Container: containerName });

        // Fix volume permissions before starting (Jupyter runs as UID 1000)
        // Run a temporary container to chown the volume
        try {
            const fixPermsContainer = await docker.createContainer({
                Image: 'alpine',
                Cmd: ['sh', '-c', 'chown -R 1000:1000 /data && chmod 755 /data'],
                HostConfig: {
                    AutoRemove: true,
                    Mounts: [{
                        Type: 'volume',
                        Source: volumeName,
                        Target: '/data'
                    }]
                }
            });
            await fixPermsContainer.start();
            await fixPermsContainer.wait();
            console.log(`[containers] Fixed volume permissions for ${username}`);
        } catch (err) {
            console.warn(`[containers] Could not fix volume permissions: ${err.message}`);
        }

        // Start container
        await container.start();

        // Write Traefik config file for routing
        await writeTraefikConfig(username, defaultRoutes);

        // Create sshpiper config for username-based SSH routing
        await createSSHPiperConfig(username);

        // Start approved services (supervisor autostart=false for jupyter and jenkins)
        let jupyterStarted = false;
        let jenkinsStarted = false;
        try {
            const { getOrCreateUserQuota } = require('../services/db-init');
            const quota = await getOrCreateUserQuota(username, req.user.email);
            if (quota.jupyter_execution_approved) {
                const exec = await container.exec({
                    Cmd: ['supervisorctl', 'start', 'jupyter'],
                    AttachStdout: true, AttachStderr: true
                });
                await exec.start({ Detach: false, Tty: false });
                jupyterStarted = true;
            }
            // Jenkins is always available — auto-start on init
            {
                const exec = await container.exec({
                    Cmd: ['supervisorctl', 'start', 'jenkins'],
                    AttachStdout: true, AttachStderr: true
                });
                await exec.start({ Detach: false, Tty: false });
                jenkinsStarted = true;
            }
        } catch (err) {
            console.log(`[containers] Could not auto-start services for ${username}:`, err.message);
        }

        return res.json({
            success: true,
            name: containerName,
            vscodeUrl: `${publicBase}/${username}/vscode/`,
            jupyterUrl: `${publicBase}/${username}/jupyter/`,
            jenkinsUrl: `${publicBase}/${username}/jenkins/`,
            jupyterStarted,
            jenkinsStarted,
            sshPort: SSHPIPER_PORT,
            sshHost: 'hydra.newpaltz.edu',
            sshUser: username
        });
    } catch (err) {
        console.error('[containers] init error:', err);
        return res.status(500).json({ success: false, message: err.message || 'Failed to initialize container' });
    }
});

// Download SSH private key
// GET /dashboard/api/containers/ssh-key
router.get('/ssh-key', async (req, res) => {
    try {
        if (!req.isAuthenticated?.() || !req.user?.email) {
            return res.status(401).json({ success: false, message: 'Not authenticated' });
        }

        const username = String(req.user.email).split('@')[0];
        const privateKey = await getSSHPrivateKey(username);

        if (!privateKey) {
            return res.status(404).json({
                success: false,
                message: 'SSH key not found. Please initialize your container first.'
            });
        }

        // Send as downloadable file
        res.setHeader('Content-Type', 'application/x-pem-file');
        res.setHeader('Content-Disposition', `attachment; filename="${username}_hydra_key"`);
        return res.send(privateKey);
    } catch (err) {
        console.error('[containers] ssh-key error:', err);
        return res.status(500).json({ success: false, message: err.message || 'Failed to get SSH key' });
    }
});

// Get SSH connection info
// GET /dashboard/api/containers/ssh-info
router.get('/ssh-info', async (req, res) => {
    try {
        if (!req.isAuthenticated?.() || !req.user?.email) {
            return res.status(401).json({ success: false, message: 'Not authenticated' });
        }

        const username = String(req.user.email).split('@')[0];
        const result = await getStudentContainer(username);

        if (!result) {
            return res.json({
                success: false,
                message: 'Container not found'
            });
        }

        const publicKey = await getSSHPublicKey(username);
        const hasPrivateKey = (await getSSHPrivateKey(username)) !== null;

        // Use sshpiper port (2222) and username-based routing
        return res.json({
            success: true,
            sshPort: SSHPIPER_PORT,
            sshHost: 'hydra.newpaltz.edu',
            sshUser: username,
            sshCommand: `ssh -i ~/.ssh/${username}_hydra_key ${username}@hydra.newpaltz.edu -p ${SSHPIPER_PORT}`,
            hasKey: hasPrivateKey,
            publicKey: publicKey
        });
    } catch (err) {
        console.error('[containers] ssh-info error:', err);
        return res.status(500).json({ success: false, message: err.message || 'Failed to get SSH info' });
    }
});

// Regenerate SSH keys (creates new key pair)
// POST /dashboard/api/containers/ssh-key/regenerate
router.post('/ssh-key/regenerate', async (req, res) => {
    try {
        if (!req.isAuthenticated?.() || !req.user?.email) {
            return res.status(401).json({ success: false, message: 'Not authenticated' });
        }

        const username = String(req.user.email).split('@')[0];
        const result = await getStudentContainer(username);

        if (!result) {
            return res.status(404).json({
                success: false,
                message: 'Container not found. Please initialize first.'
            });
        }

        // Delete existing keys
        const privateKeyPath = path.join(SSH_KEYS_DIR, `${username}_id_ed25519`);
        const publicKeyPath = `${privateKeyPath}.pub`;
        try {
            await fs.unlink(privateKeyPath);
            await fs.unlink(publicKeyPath);
        } catch {
            // Keys might not exist
        }

        // Generate new keys
        const { publicKey } = await generateSSHKeys(username);

        if (runtimeConfig.isKubernetes()) {
            // Update sshpiper config with new keys
            await k8sContainers.updateSshPiperConfig(username);

            // Patch the K8s secret with the new public key
            try {
                const k8sClient = require('../services/k8s-client');
                await k8sClient.patchSecret(`student-${username}-creds`, runtimeConfig.k8s.namespace, {
                    stringData: { ssh_public_key: publicKey }
                });
            } catch (err) {
                console.warn(`[containers] Could not patch SSH key into K8s secret:`, err.message);
            }

            // Restart the pod to pick up the new SSH_PUBLIC_KEY env var
            try {
                await k8sContainers.stopContainer(username);
                await k8sContainers.startContainer(username);
            } catch (err) {
                console.warn(`[containers] Could not restart pod for SSH key update:`, err.message);
            }

            return res.json({
                success: true,
                message: 'New SSH keys generated and container restarted.',
                publicKey: publicKey
            });
        }

        // Docker mode
        // Update sshpiper config with new keys
        await createSSHPiperConfig(username);

        // Update the container's SSH key by restarting it with new env
        // The container will pick up the new key on restart
        const container = result.container;

        // Stop container if running
        if (result.info.State.Running) {
            await container.stop();
        }

        // Update container environment with new public key
        // Note: Docker doesn't allow updating env vars directly, so we need to
        // store the key in a way the container can access on restart

        // For now, we'll need to wipe and recreate - inform user
        return res.json({
            success: true,
            message: 'New SSH keys generated. Please restart your container for changes to take effect.',
            publicKey: publicKey
        });
    } catch (err) {
        console.error('[containers] ssh-key regenerate error:', err);
        return res.status(500).json({ success: false, message: err.message || 'Failed to regenerate SSH key' });
    }
});

// ========================================
// JUPYTER EXECUTION APPROVAL
// ========================================

// GET /dashboard/api/containers/jupyter-status
// Check if user has Jupyter execution approval
router.get('/jupyter-status', async (req, res) => {
    try {
        if (!req.isAuthenticated?.() || !req.user?.email) {
            return res.status(401).json({ success: false, message: 'Not authenticated' });
        }

        const username = String(req.user.email).split('@')[0];

        // Get user quota to check approval status
        const { getOrCreateUserQuota } = require('../services/db-init');
        const quota = await getOrCreateUserQuota(username, req.user.email);

        return res.json({
            success: true,
            jupyter_execution_approved: !!quota.jupyter_execution_approved,
            gpu_access_approved: !!quota.gpu_access_approved,
            message: quota.jupyter_execution_approved
                ? 'Jupyter execution is enabled. You can run notebooks.'
                : 'Jupyter execution requires approval. You can edit notebooks but cannot run cells until approved.'
        });
    } catch (err) {
        console.error('[containers] jupyter-status error:', err);
        return res.status(500).json({ success: false, message: 'Failed to check Jupyter status' });
    }
});

// POST /dashboard/api/containers/jupyter-request
// Request Jupyter execution access
router.post('/jupyter-request', async (req, res) => {
    try {
        if (!req.isAuthenticated?.() || !req.user?.email) {
            return res.status(401).json({ success: false, message: 'Not authenticated' });
        }

        const username = String(req.user.email).split('@')[0];
        const { reason } = req.body;

        // Get user quota to check current status
        const { getOrCreateUserQuota, getUserPendingRequests, createResourceRequest } = require('../services/db-init');
        const quota = await getOrCreateUserQuota(username, req.user.email);

        if (quota.jupyter_execution_approved) {
            return res.json({
                success: true,
                already_approved: true,
                message: 'Jupyter execution is already approved for your account.'
            });
        }

        // Check for existing pending request
        const pendingRequests = await getUserPendingRequests(username);
        const hasPendingJupyterRequest = pendingRequests.some(r => r.request_type === 'jupyter_execution');

        if (hasPendingJupyterRequest) {
            return res.status(400).json({
                success: false,
                message: 'You already have a pending Jupyter execution request. Please wait for admin review.'
            });
        }

        // Create a Jupyter execution request
        const requestId = await createResourceRequest({
            username,
            email: req.user.email,
            target_node: 'hydra', // Jupyter runs locally
            memory_gb: 0,
            cpus: 0,
            storage_gb: 0,
            gpu_count: 0,
            preset_id: null,
            request_type: 'jupyter_execution',
            auto_approved: false,
            reason: reason || 'Request for Jupyter notebook execution access'
        });

        console.log(`[containers] Jupyter execution request ${requestId} created for ${username}`);

        return res.json({
            success: true,
            request_id: requestId,
            message: 'Jupyter execution request submitted. An admin will review your request.'
        });
    } catch (err) {
        console.error('[containers] jupyter-request error:', err);
        return res.status(500).json({ success: false, message: 'Failed to submit Jupyter request' });
    }
});

// ========================================
// JENKINS EXECUTION APPROVAL
// ========================================

// GET /dashboard/api/containers/jenkins-status
// Check if user has Jenkins execution approval
router.get('/jenkins-status', async (req, res) => {
    try {
        if (!req.isAuthenticated?.() || !req.user?.email) {
            return res.status(401).json({ success: false, message: 'Not authenticated' });
        }
        const username = String(req.user.email).split('@')[0];
        const { getOrCreateUserQuota } = require('../services/db-init');
        const quota = await getOrCreateUserQuota(username, req.user.email);
        return res.json({
            success: true,
            jenkins_execution_approved: !!quota.jenkins_execution_approved,
            message: quota.jenkins_execution_approved
                ? 'Jenkins is enabled. You can run CI/CD pipelines.'
                : 'Jenkins requires approval. Request access to use CI/CD features.'
        });
    } catch (err) {
        console.error('[containers] jenkins-status error:', err);
        return res.status(500).json({ success: false, message: 'Failed to check Jenkins status' });
    }
});

// POST /dashboard/api/containers/jenkins-request
// Request Jenkins execution access
router.post('/jenkins-request', async (req, res) => {
    try {
        if (!req.isAuthenticated?.() || !req.user?.email) {
            return res.status(401).json({ success: false, message: 'Not authenticated' });
        }
        const username = String(req.user.email).split('@')[0];
        const { reason } = req.body;
        const { getOrCreateUserQuota, getUserPendingRequests, createResourceRequest } = require('../services/db-init');
        const quota = await getOrCreateUserQuota(username, req.user.email);

        if (quota.jenkins_execution_approved) {
            return res.json({ success: true, already_approved: true, message: 'Jenkins is already approved for your account.' });
        }

        const pendingRequests = await getUserPendingRequests(username);
        const hasPendingJenkinsRequest = pendingRequests.some(r => r.request_type === 'jenkins_execution');
        if (hasPendingJenkinsRequest) {
            return res.status(400).json({ success: false, message: 'You already have a pending Jenkins request. Please wait for admin review.' });
        }

        const requestId = await createResourceRequest({
            username,
            email: req.user.email,
            target_node: 'hydra',
            memory_gb: 0, cpus: 0, storage_gb: 0, gpu_count: 0,
            preset_id: null,
            request_type: 'jenkins_execution',
            auto_approved: false,
            reason: reason || 'Request for Jenkins CI/CD access'
        });

        console.log(`[containers] Jenkins request ${requestId} created for ${username}`);
        return res.json({ success: true, request_id: requestId, message: 'Jenkins request submitted. An admin will review your request.' });
    } catch (err) {
        console.error('[containers] jenkins-request error:', err);
        return res.status(500).json({ success: false, message: 'Failed to submit Jenkins request' });
    }
});

// Start student container
// POST /dashboard/api/containers/start
router.post('/start', async (req, res) => {
    try {
        if (!req.isAuthenticated?.() || !req.user?.email) {
            return res.status(401).json({ success: false, message: 'Not authenticated' });
        }

        const username = String(req.user.email).split('@')[0];

        // ========== KUBERNETES MODE ==========
        if (runtimeConfig.isKubernetes()) {
            // Get container config from database to ensure we use correct node/resources after migration
            const { getOrCreateContainerConfig } = require('../services/db-init');
            const containerConfig = await getOrCreateContainerConfig(username, `student-${username}`);

            console.log(`[containers] Starting container for ${username}, current_node: ${containerConfig.current_node}`);

            const result = await k8sContainers.startContainer(username, req.user.email, containerConfig);
            return res.json(result);
        }

        // ========== DOCKER MODE ==========
        const result = await getStudentContainer(username);

        if (!result) {
            return res.status(404).json({ success: false, message: 'Container not found. Please initialize first.' });
        }

        const { container, info } = result;

        if (info.State.Running) {
            return res.json({ success: true, message: 'Container already running' });
        }

        await container.start();
        return res.json({ success: true });
    } catch (err) {
        console.error('[containers] start error:', err);
        // Provide better error context for K8s errors
        let errorMessage = err.message || 'Failed to start container';
        if (err.body?.message) {
            console.error('[containers] K8s API error:', err.body.message);
            errorMessage = `K8s error: ${err.body.message}`;
        }
        if (err.statusCode === 409) {
            errorMessage = 'Container already exists. Please wait a moment and try again.';
        } else if (err.statusCode === 422) {
            errorMessage = 'Invalid container configuration. Please contact support.';
        }
        return res.status(500).json({ success: false, message: errorMessage });
    }
});

// Stop student container
// POST /dashboard/api/containers/stop
router.post('/stop', async (req, res) => {
    try {
        if (!req.isAuthenticated?.() || !req.user?.email) {
            return res.status(401).json({ success: false, message: 'Not authenticated' });
        }

        const username = String(req.user.email).split('@')[0];

        // ========== KUBERNETES MODE ==========
        if (runtimeConfig.isKubernetes()) {
            const result = await k8sContainers.stopContainer(username);
            return res.json(result);
        }

        // ========== DOCKER MODE ==========
        const result = await getStudentContainer(username);

        if (!result) {
            return res.status(404).json({ success: false, message: 'Container not found' });
        }

        const { container, info } = result;

        if (!info.State.Running) {
            return res.json({ success: true, message: 'Container already stopped' });
        }

        await container.stop({ t: 10 });
        return res.json({ success: true });
    } catch (err) {
        console.error('[containers] stop error:', err);
        return res.status(500).json({ success: false, message: err.message || 'Failed to stop container' });
    }
});

// Restart student container
// POST /dashboard/api/containers/restart
router.post('/restart', async (req, res) => {
    try {
        if (!req.isAuthenticated?.() || !req.user?.email) {
            return res.status(401).json({ success: false, message: 'Not authenticated' });
        }

        const username = String(req.user.email).split('@')[0];

        // ========== KUBERNETES MODE ==========
        if (runtimeConfig.isKubernetes()) {
            // Stop then start the container
            await k8sContainers.stopContainer(username);
            // Wait a moment for pod to terminate
            await new Promise(resolve => setTimeout(resolve, 2000));
            const result = await k8sContainers.startContainer(username);
            return res.json(result);
        }

        // ========== DOCKER MODE ==========
        const result = await getStudentContainer(username);

        if (!result) {
            return res.status(404).json({ success: false, message: 'Container not found' });
        }

        const { container } = result;
        await container.restart({ t: 10 });
        return res.json({ success: true, message: 'Container restarted' });
    } catch (err) {
        console.error('[containers] restart error:', err);
        return res.status(500).json({ success: false, message: err.message || 'Failed to restart container' });
    }
});

// Get container status
// GET /dashboard/api/containers/status
router.get('/status', async (req, res) => {
    try {
        if (!req.isAuthenticated?.() || !req.user?.email) {
            return res.status(401).json({ success: false, message: 'Not authenticated' });
        }

        const username = String(req.user.email).split('@')[0];

        // ========== KUBERNETES MODE ==========
        if (runtimeConfig.isKubernetes()) {
            const status = await k8sContainers.getContainerStatus(username);

            // Get container config for resource info (same as Docker mode)
            const { getOrCreateContainerConfig, getOrCreateUserQuota } = require('../services/db-init');
            const containerConfig = await getOrCreateContainerConfig(username, `student-${username}`);
            const userQuota = await getOrCreateUserQuota(username, req.user.email);

            // Check if user has approved GPU access to a different node
            let approvedTargetNode = null;
            if (userQuota.cerberus_approved && containerConfig.current_node !== 'cerberus') {
                approvedTargetNode = 'cerberus';
            } else if (userQuota.chimera_approved && containerConfig.current_node !== 'chimera') {
                approvedTargetNode = 'chimera';
            }

            // Check for active migration
            let migrationStatus = null;
            try {
                const migrationProgress = require('../services/migration-progress');
                const migration = await migrationProgress.getMigrationStatus(username);
                if (migration && migration.status === 'in_progress') {
                    migrationStatus = {
                        inProgress: true,
                        fromNode: migration.fromNode,
                        toNode: migration.toNode,
                        currentStep: migration.currentStep,
                        stepLabel: migration.stepInfo?.label || migration.currentStep,
                        stepIcon: migration.stepInfo?.icon || '🔄',
                        progressPercent: migration.progressPercent
                    };
                }
            } catch (err) {
                // Migration progress module might not be loaded
            }

            return res.json({
                success: true,
                exists: status.exists,
                state: status.exists ? status.status : 'not_created',
                running: status.running || false,
                startedAt: status.startedAt,
                node: status.node || containerConfig.current_node,
                restartCount: status.restartCount,
                resources: {
                    cpu: containerConfig.cpus,
                    memory_gb: containerConfig.memory_gb,
                    storage_gb: containerConfig.storage_gb,
                    gpu_count: containerConfig.gpu_count,
                    node: status.node || containerConfig.current_node,
                    preset: containerConfig.preset_tier,
                    approved_target_node: approvedTargetNode,
                    duration_days: containerConfig.duration_days,
                    resources_expire_at: containerConfig.resources_expire_at
                },
                migration: migrationStatus,
                k8sMode: true
            });
        }

        // ========== DOCKER MODE ==========
        const result = await getStudentContainer(username);

        // Get container config for resource info
        const { getOrCreateContainerConfig, getOrCreateUserQuota } = require('../services/db-init');
        const containerConfig = await getOrCreateContainerConfig(username, `student-${username}`);
        const userQuota = await getOrCreateUserQuota(username, req.user.email);

        // Check if user has approved GPU access to a different node
        let approvedTargetNode = null;
        if (userQuota.cerberus_approved && containerConfig.current_node !== 'cerberus') {
            approvedTargetNode = 'cerberus';
        } else if (userQuota.chimera_approved && containerConfig.current_node !== 'chimera') {
            approvedTargetNode = 'chimera';
        }

        if (!result) {
            return res.json({
                success: true,
                exists: false,
                state: 'not_created',
                resources: {
                    cpu: containerConfig.cpus,
                    memory_gb: containerConfig.memory_gb,
                    storage_gb: containerConfig.storage_gb,
                    gpu_count: containerConfig.gpu_count,
                    node: containerConfig.current_node,
                    preset: containerConfig.preset_tier,
                    approved_target_node: approvedTargetNode
                }
            });
        }

        const { info } = result;

        return res.json({
            success: true,
            exists: true,
            state: info.State.Status,
            running: info.State.Running,
            startedAt: info.State.StartedAt,
            finishedAt: info.State.FinishedAt,
            resources: {
                cpu: containerConfig.cpus,
                memory_gb: containerConfig.memory_gb,
                storage_gb: containerConfig.storage_gb,
                gpu_count: containerConfig.gpu_count,
                node: containerConfig.current_node,
                preset: containerConfig.preset_tier,
                approved_target_node: approvedTargetNode
            }
        });
    } catch (err) {
        console.error('[containers] status error:', err);
        return res.status(500).json({ success: false, message: 'Failed to get status' });
    }
});

// Migrate container to approved GPU node
// POST /dashboard/api/containers/migrate
router.post('/migrate', async (req, res) => {
    try {
        if (!req.isAuthenticated?.() || !req.user?.email) {
            return res.status(401).json({ success: false, message: 'Not authenticated' });
        }

        if (!require('../config/resources').nodeMoveEnabled()) {
            return res.status(403).json({ success: false, message: 'Moving containers between machines is currently disabled.' });
        }

        const username = String(req.user.email).split('@')[0];
        const { target_node } = req.body;

        if (!target_node || !['hydra', 'chimera', 'cerberus'].includes(target_node)) {
            return res.status(400).json({ success: false, message: 'Invalid target node' });
        }

        // Get user quota to verify approval
        const { getOrCreateUserQuota, getOrCreateContainerConfig, updateContainerConfig } = require('../services/db-init');
        const userQuota = await getOrCreateUserQuota(username, req.user.email);
        const containerConfig = await getOrCreateContainerConfig(username, `student-${username}`);

        // Moving to Hydra is always allowed (resource downgrade)
        // GPU nodes require approval
        if (target_node === 'cerberus' && !userQuota.cerberus_approved) {
            return res.status(403).json({ success: false, message: 'Not approved for Cerberus' });
        }
        if (target_node === 'chimera' && !userQuota.chimera_approved) {
            return res.status(403).json({ success: false, message: 'Not approved for Chimera' });
        }

        // Get node config
        const nodeConfig = resourceConfig.nodes[target_node];
        if (!nodeConfig) {
            return res.status(400).json({ success: false, message: 'Unknown target node' });
        }

        console.log(`[containers] Migrating ${username} from ${containerConfig.current_node} to ${target_node}`);

        // ========== KUBERNETES MODE ==========
        if (runtimeConfig.isKubernetes()) {
            // When moving back to Hydra, downgrade to standard (no GPU) preset
            const isDowngrade = target_node === 'hydra' && containerConfig.current_node !== 'hydra';
            const migrateConfig = isDowngrade ? {
                memory_gb: 2,
                memory_mb: 2048,
                cpus: 1,
                gpu_count: 0,
                storage_gb: containerConfig.storage_gb,
                preset: 'standard'
            } : {
                memory_gb: containerConfig.memory_gb,
                memory_mb: containerConfig.memory_gb * 1024,
                cpus: containerConfig.cpus,
                gpu_count: containerConfig.gpu_count,
                storage_gb: containerConfig.storage_gb,
                preset: containerConfig.preset_tier
            };

            // Use K8s migration - deletes pod and recreates on target node
            const result = await k8sContainers.migrateContainer(username, req.user.email, target_node, migrateConfig);

            // Update container config in database
            const dbUpdate = {
                current_node: target_node,
                last_migration_at: new Date().toISOString()
            };
            if (isDowngrade) {
                dbUpdate.memory_gb = 2;
                dbUpdate.cpus = 1;
                dbUpdate.gpu_count = 0;
                dbUpdate.preset_tier = 'standard';
                dbUpdate.duration_days = null;
                dbUpdate.resources_expire_at = null;
            }
            await updateContainerConfig(username, dbUpdate);

            return res.json({
                success: true,
                message: result.message,
                target_node: result.target_node,
                gpu_count: result.gpu_count,
                node_label: result.node_label,
                k8sMode: true
            });
        }

        // ========== DOCKER MODE ==========
        // Step 1: Stop and remove current container on Hydra (if exists)
        const currentContainer = await getStudentContainer(username);
        if (currentContainer) {
            const { container, info } = currentContainer;
            if (info.State.Running) {
                console.log(`[containers] Stopping container on ${containerConfig.current_node}`);
                await container.stop();
            }
            console.log(`[containers] Removing container on ${containerConfig.current_node}`);
            await container.remove();
        }

        // Step 2: Connect to target node's Docker
        const Docker = require('dockerode');
        const targetDocker = new Docker({ host: nodeConfig.host, port: 2376 });

        // Verify connection
        try {
            await targetDocker.ping();
        } catch (pingErr) {
            console.error(`[containers] Cannot connect to ${target_node}:`, pingErr.message);
            return res.status(500).json({
                success: false,
                message: `Cannot connect to ${target_node}. Docker may not be accessible.`
            });
        }

        // Step 3: Clean up any existing container on target node
        const containerName = `student-${username}`;
        try {
            const existingContainer = targetDocker.getContainer(containerName);
            const existingInfo = await existingContainer.inspect();
            console.log(`[containers] Found existing container on ${target_node}, removing...`);
            if (existingInfo.State.Running) {
                await existingContainer.stop();
            }
            await existingContainer.remove();
        } catch (err) {
            // Container doesn't exist on target - that's fine
            if (err.statusCode !== 404) {
                console.warn(`[containers] Could not check/remove existing container on ${target_node}:`, err.message);
            }
        }

        // Step 4: Create container on target node with GPU support
        const { publicKey } = await generateSSHKeys(username);

        // Calculate SSH port
        const usernameHash = crypto.createHash('md5').update(username).digest('hex');
        const sshPort = 22000 + (parseInt(usernameHash.substring(0, 4), 16) % 10000);

        // Prepare GPU runtime options
        const hostConfig = {
            Memory: resourceConfig.memoryToBytes(containerConfig.memory_gb),
            NanoCpus: resourceConfig.cpusToNanoCpus(containerConfig.cpus),
            RestartPolicy: { Name: 'unless-stopped' },
            PortBindings: {
                '22/tcp': [{ HostPort: String(sshPort) }]
            }
        };

        // Add GPU access
        if (containerConfig.gpu_count > 0) {
            hostConfig.DeviceRequests = [{
                Driver: 'nvidia',
                Count: containerConfig.gpu_count,
                Capabilities: [['gpu']]
            }];
        }

        console.log(`[containers] Creating container on ${target_node} with ${containerConfig.gpu_count} GPUs`);

        const newContainer = await targetDocker.createContainer({
            Image: nodeConfig.defaultImage || STUDENT_IMAGE,
            name: containerName,
            Env: [
                `USERNAME=${username}`,
                `SSH_PUBLIC_KEY=${publicKey}`,
                `NODE=${target_node}`
            ],
            HostConfig: hostConfig
        });

        // Step 4: Start the container
        await newContainer.start();
        console.log(`[containers] Container started on ${target_node}`);

        // Step 5: Update sshpiper config to route to new node
        await createSSHPiperConfig(username, target_node, sshPort);

        // Step 6: Update container config in database
        await updateContainerConfig(username, {
            current_node: target_node,
            last_migration_at: new Date().toISOString()
        });

        return res.json({
            success: true,
            message: `Successfully migrated to ${target_node}`,
            target_node,
            gpu_count: containerConfig.gpu_count,
            sshPort: SSHPIPER_PORT,
            sshHost: 'hydra.newpaltz.edu',
            sshUser: username
        });

    } catch (err) {
        console.error('[containers] migrate error:', err);
        return res.status(500).json({ success: false, message: err.message || 'Migration failed' });
    }
});

// POST /dashboard/api/containers/cancel-migration
router.post('/cancel-migration', async (req, res) => {
    try {
        if (!req.isAuthenticated?.() || !req.user?.email) {
            return res.status(401).json({ success: false, message: 'Not authenticated' });
        }

        const username = String(req.user.email).split('@')[0];
        const migrationProgress = require('../services/migration-progress');

        const result = await migrationProgress.cancelMigration(username);
        if (!result.success) {
            return res.status(400).json(result);
        }

        console.log(`[containers] Migration cancellation requested for ${username}`);
        return res.json({ success: true, message: 'Migration cancellation requested. Your container will be restored shortly.' });
    } catch (err) {
        console.error('[containers] cancel-migration error:', err);
        return res.status(500).json({ success: false, message: err.message || 'Failed to cancel migration' });
    }
});

// Decline GPU approval (cancel before migrating)
// POST /dashboard/api/containers/decline-gpu
router.post('/decline-gpu', async (req, res) => {
    try {
        if (!req.isAuthenticated?.() || !req.user?.email) {
            return res.status(401).json({ success: false, message: 'Not authenticated' });
        }

        const username = String(req.user.email).split('@')[0];
        const { updateUserQuota, updateContainerConfig } = require('../services/db-init');
        await updateUserQuota(username, {
            chimera_approved: false,
            cerberus_approved: false
        });
        await updateContainerConfig(username, {
            duration_days: null,
            resources_expire_at: null
        });

        console.log(`[containers] ${username} declined GPU approval`);
        return res.json({ success: true, message: 'GPU approval declined' });
    } catch (err) {
        console.error('[containers] decline-gpu error:', err);
        return res.status(500).json({ success: false, message: err.message || 'Failed to decline GPU' });
    }
});

// Get service statuses (via supervisorctl)
// GET /dashboard/api/containers/services
router.get('/services', async (req, res) => {
    try {
        if (!req.isAuthenticated?.() || !req.user?.email) {
            return res.status(401).json({ success: false, message: 'Not authenticated' });
        }

        const username = String(req.user.email).split('@')[0];

        // ========== KUBERNETES MODE ==========
        if (runtimeConfig.isKubernetes()) {
            // Use real supervisor status check via HTTP
            const serviceStatus = await k8sContainers.getServiceStatus(username);
            if (serviceStatus.error === 'Container not found') {
                return res.status(404).json({ success: false, message: 'Container not found' });
            }
            return res.json({
                success: true,
                services: serviceStatus.services,
                containerRunning: serviceStatus.containerRunning,
                k8sMode: true,
                ...(serviceStatus.error && { warning: serviceStatus.error })
            });
        }

        // ========== DOCKER MODE ==========
        const result = await getStudentContainer(username);

        if (!result) {
            return res.status(404).json({ success: false, message: 'Container not found' });
        }

        const { container, info } = result;

        if (!info.State.Running) {
            return res.json({ success: true, services: [], containerRunning: false });
        }

        // Execute supervisorctl status (may not exist in minimal containers)
        try {
            const exec = await container.exec({
                Cmd: ['supervisorctl', 'status'],
                AttachStdout: true,
                AttachStderr: true
            });

            const stream = await exec.start({ Detach: false, Tty: false });

            let output = '';
            stream.on('data', (chunk) => {
                // Strip Docker stream header (first 8 bytes)
                if (chunk.length > 8) {
                    output += chunk.slice(8).toString('utf8');
                }
            });

            await new Promise((resolve, reject) => {
                stream.on('end', resolve);
                stream.on('error', reject);
            });

            // Check if supervisorctl execution failed (command not found)
            const execResult = await exec.inspect();
            if (execResult.ExitCode !== 0 && output.includes('not found')) {
                // No supervisor - container manages its own processes
                return res.json({ success: true, services: [], containerRunning: true, noSupervisor: true });
            }

            // Parse supervisorctl output
            // Format: "program_name    STATE    pid 123, uptime 1:23:45"
            const services = [];
            const lines = output.trim().split('\n');

            for (const line of lines) {
                const match = line.match(/^(\S+)\s+(\S+)/);
                if (match) {
                    const [, name, state] = match;
                    // Only include managed services
                    if (name === 'code-server' || name === 'jupyter' || name === 'jenkins') {
                        services.push({
                            name,
                            running: state === 'RUNNING',
                            state
                        });
                    }
                }
            }

            return res.json({ success: true, services, containerRunning: true });
        } catch (execErr) {
            // supervisorctl not available - container manages its own processes
            console.log('[containers] supervisorctl not available:', execErr.message);
            return res.json({ success: true, services: [], containerRunning: true, noSupervisor: true });
        }
    } catch (err) {
        console.error('[containers] services error:', err);
        return res.status(500).json({ success: false, message: 'Failed to get service status' });
    }
});

// Start a service
// POST /dashboard/api/containers/services/:service/start
router.post('/services/:service/start', async (req, res) => {
    try {
        if (!req.isAuthenticated?.() || !req.user?.email) {
            return res.status(401).json({ success: false, message: 'Not authenticated' });
        }

        const serviceName = String(req.params.service || '').trim();
        if (!['code-server', 'jupyter', 'jenkins'].includes(serviceName)) {
            return res.status(400).json({ success: false, message: 'Invalid service name' });
        }

        const username = String(req.user.email).split('@')[0];

        // ========== KUBERNETES MODE ==========
        if (runtimeConfig.isKubernetes()) {
            try {
                await k8sContainers.controlService(username, serviceName, 'start');
                return res.json({ success: true, k8sMode: true });
            } catch (err) {
                console.error(`[containers] K8s service start failed for ${username}/${serviceName}:`, err.message);
                return res.status(500).json({ success: false, message: err.message });
            }
        }

        // ========== DOCKER MODE ==========
        const result = await getStudentContainer(username);

        if (!result) {
            return res.status(404).json({ success: false, message: 'Container not found' });
        }

        const { container, info } = result;

        if (!info.State.Running) {
            return res.status(400).json({ success: false, message: 'Container not running' });
        }

        // Execute supervisorctl start
        const exec = await container.exec({
            Cmd: ['supervisorctl', 'start', serviceName],
            AttachStdout: true,
            AttachStderr: true
        });

        const stream = await exec.start({ Detach: false, Tty: false });

        // Collect output
        let output = '';
        await new Promise((resolve, reject) => {
            stream.on('data', (chunk) => { output += chunk.toString(); });
            stream.on('end', resolve);
            stream.on('error', reject);
        });

        // Check exec result
        const inspectResult = await exec.inspect();
        if (inspectResult.ExitCode !== 0) {
            console.error('[containers] supervisorctl start failed:', output);
            // Check if supervisorctl doesn't exist
            if (output.includes('not found') || output.includes('No such file')) {
                return res.status(400).json({ success: false, message: 'Service management not available in this container' });
            }
            return res.status(500).json({ success: false, message: output.trim() || 'Service start failed' });
        }

        return res.json({ success: true });
    } catch (err) {
        console.error('[containers] start service error:', err);
        // Check if it's a command not found error
        if (err.message && (err.message.includes('not found') || err.message.includes('No such file'))) {
            return res.status(400).json({ success: false, message: 'Service management not available in this container' });
        }
        return res.status(500).json({ success: false, message: err.message || 'Failed to start service' });
    }
});

// Stop a service
// POST /dashboard/api/containers/services/:service/stop
router.post('/services/:service/stop', async (req, res) => {
    try {
        if (!req.isAuthenticated?.() || !req.user?.email) {
            return res.status(401).json({ success: false, message: 'Not authenticated' });
        }

        const serviceName = String(req.params.service || '').trim();
        if (!['code-server', 'jupyter', 'jenkins'].includes(serviceName)) {
            return res.status(400).json({ success: false, message: 'Invalid service name' });
        }

        const username = String(req.user.email).split('@')[0];

        // ========== KUBERNETES MODE ==========
        if (runtimeConfig.isKubernetes()) {
            try {
                await k8sContainers.controlService(username, serviceName, 'stop');
                return res.json({ success: true, k8sMode: true });
            } catch (err) {
                console.error(`[containers] K8s service stop failed for ${username}/${serviceName}:`, err.message);
                return res.status(500).json({ success: false, message: err.message });
            }
        }

        // ========== DOCKER MODE ==========
        const result = await getStudentContainer(username);

        if (!result) {
            return res.status(404).json({ success: false, message: 'Container not found' });
        }

        const { container, info } = result;

        if (!info.State.Running) {
            return res.status(400).json({ success: false, message: 'Container not running' });
        }

        // Execute supervisorctl stop (may not exist in minimal containers)
        const exec = await container.exec({
            Cmd: ['supervisorctl', 'stop', serviceName],
            AttachStdout: true,
            AttachStderr: true
        });

        const stream = await exec.start({ Detach: false, Tty: false });

        // Collect output
        let output = '';
        await new Promise((resolve, reject) => {
            stream.on('data', (chunk) => { output += chunk.toString(); });
            stream.on('end', resolve);
            stream.on('error', reject);
        });

        // Check exec result
        const inspectResult = await exec.inspect();
        if (inspectResult.ExitCode !== 0) {
            console.error('[containers] supervisorctl stop failed:', output);
            // Check if supervisorctl doesn't exist
            if (output.includes('not found') || output.includes('No such file')) {
                return res.status(400).json({ success: false, message: 'Service management not available in this container' });
            }
            return res.status(500).json({ success: false, message: output.trim() || 'Service stop failed' });
        }

        return res.json({ success: true });
    } catch (err) {
        console.error('[containers] stop service error:', err);
        // Check if it's a command not found error
        if (err.message && (err.message.includes('not found') || err.message.includes('No such file'))) {
            return res.status(400).json({ success: false, message: 'Service management not available in this container' });
        }
        return res.status(500).json({ success: false, message: err.message || 'Failed to stop service' });
    }
});

// Get port routes
// GET /dashboard/api/containers/routes
router.get('/routes', async (req, res) => {
    try {
        if (!req.isAuthenticated?.() || !req.user?.email) {
            return res.status(401).json({ success: false, message: 'Not authenticated' });
        }

        const username = String(req.user.email).split('@')[0];
        const host = 'hydra.newpaltz.edu';
        const publicBase = (process.env.PUBLIC_STUDENTS_BASE || `https://${host}/students`).replace(/\/$/, '');

        // ========== KUBERNETES MODE ==========
        if (runtimeConfig.isKubernetes()) {
            const routes = await k8sContainers.getRoutes(username);
            const routesWithUrls = routes.map(r => ({
                endpoint: r.endpoint,
                port: r.port,
                public: r.public !== undefined ? r.public : r.default ? false : true,
                default: r.default || false,
                startCommand: r.startCommand || null,
                stripPrefix: r.strip_prefix !== false,
                url: `${publicBase}/${username}/${r.endpoint}/`
            }));
            return res.json({ success: true, routes: routesWithUrls, k8sMode: true });
        }

        // ========== DOCKER MODE ==========
        const result = await getStudentContainer(username);

        if (!result) {
            return res.status(404).json({ success: false, message: 'Container not found' });
        }

        const { container, info } = result;

        // Read routes from file inside the container (new file-based approach)
        let routes = [];
        if (info.State.Running) {
            try {
                const routesExec = await container.exec({
                    Cmd: ['sh', '-c', 'cat /home/student/.hydra_routes 2>/dev/null || echo "[]"'],
                    AttachStdout: true,
                    AttachStderr: true
                });
                const routesStream = await routesExec.start({ Detach: false, Tty: false });
                let routesOutput = '';
                routesStream.on('data', (chunk) => {
                    if (chunk.length > 8) {
                        routesOutput += chunk.slice(8).toString('utf8');
                    }
                });
                await new Promise((resolve) => routesStream.on('end', resolve));
                routes = JSON.parse(routesOutput.trim()) || [];
            } catch (e) {
                console.error('[containers] Failed to read routes file:', e);
            }
        }

        // Fall back to Docker labels if file doesn't exist (backwards compatibility)
        if (routes.length === 0) {
            const labels = info.Config.Labels || {};
            const routesJson = labels['hydra.port_routes'] || '[]';
            try {
                routes = JSON.parse(routesJson);
            } catch (e) {
                console.error('[containers] Failed to parse port_routes:', e);
            }
        }

        // Add URLs to routes
        const routesWithUrls = routes.map(route => ({
            ...route,
            url: `${publicBase}/${username}/${route.endpoint}/`
        }));

        return res.json({ success: true, routes: routesWithUrls });
    } catch (err) {
        console.error('[containers] get routes error:', err);
        return res.status(500).json({ success: false, message: 'Failed to get routes' });
    }
});

// Add a port route
// POST /dashboard/api/containers/routes { endpoint, port }
router.post('/routes', async (req, res) => {
    try {
        if (!req.isAuthenticated?.() || !req.user?.email) {
            return res.status(401).json({ success: false, message: 'Not authenticated' });
        }

        const endpoint = String(req.body?.endpoint || '').trim().toLowerCase();
        const port = Number(req.body?.port);

        // Validate endpoint
        if (!endpoint || !/^[a-z0-9-]{1,40}$/.test(endpoint)) {
            return res.status(400).json({ success: false, message: 'Invalid endpoint name (alphanumeric and hyphens only)' });
        }

        if (RESERVED_ENDPOINTS.includes(endpoint)) {
            return res.status(400).json({ success: false, message: 'Endpoint name is reserved' });
        }

        // Validate port
        if (!port || port < 1024 || port > 65535) {
            return res.status(400).json({ success: false, message: 'Port must be between 1024 and 65535' });
        }

        if (RESERVED_PORTS.includes(port)) {
            return res.status(400).json({ success: false, message: 'Port is reserved for essential services' });
        }

        const username = String(req.user.email).split('@')[0];

        // ========== KUBERNETES MODE ==========
        if (runtimeConfig.isKubernetes()) {
            const status = await k8sContainers.getContainerStatus(username);
            if (!status.exists) {
                return res.status(404).json({ success: false, message: 'Container not found' });
            }

            const existingRoutes = await k8sContainers.getRoutes(username);
            if (existingRoutes.some(r => r.endpoint === endpoint)) {
                return res.status(400).json({ success: false, message: 'Endpoint already exists' });
            }
            if (existingRoutes.some(r => r.port === port)) {
                return res.status(400).json({ success: false, message: 'Port already in use by another endpoint' });
            }

            const isPublic = req.body.public !== false; // default to public
            const stripPrefix = req.body.stripPrefix === true; // default to false
            const startCommand = req.body.startCommand ? String(req.body.startCommand).trim() : null;

            // Validate start command
            if (startCommand) {
                if (startCommand.length > 500) {
                    return res.status(400).json({ success: false, message: 'Start command too long (max 500 chars)' });
                }
                if (/[\x00-\x08\x0e-\x1f]/.test(startCommand)) {
                    return res.status(400).json({ success: false, message: 'Start command contains invalid characters' });
                }
            }

            // addRoute saves to DB and creates K8s resources
            const result = await k8sContainers.addRoute(username, endpoint, port, isPublic, startCommand, stripPrefix);

            // Create supervisor.d config if start command provided and pod is running
            if (startCommand) {
                try {
                    await k8sContainers.writeSupervisorConfig(
                        runtimeConfig.k8s.namespace, username, endpoint, startCommand
                    );
                    // Reload supervisor via k8s-client exec
                    const k8sClient = require('../services/k8s-client');
                    await k8sClient.execInPod(
                        `student-${username}`,
                        ['sh', '-c', 'supervisorctl reread && supervisorctl update'],
                        'student',
                        runtimeConfig.k8s.namespace
                    );
                    console.log(`[containers] Created supervisor.d/${endpoint}.conf for ${username}: ${startCommand}`);
                } catch (supervisorErr) {
                    console.warn(`[containers] Could not create supervisor config for ${username}/${endpoint}:`, supervisorErr.message);
                    // Non-fatal — supervisor config will be restored on next pod start
                }
            }

            const host = 'hydra.newpaltz.edu';
            const publicBase = (process.env.PUBLIC_STUDENTS_BASE || `https://${host}/students`).replace(/\/$/, '');

            return res.json({
                success: true,
                route: {
                    endpoint,
                    port,
                    public: isPublic,
                    startCommand,
                    url: `${publicBase}/${username}/${endpoint}/`
                }
            });
        }

        // ========== DOCKER MODE ==========
        const containerName = `student-${username}`;
        const result = await getStudentContainer(username);

        if (!result) {
            return res.status(404).json({ success: false, message: 'Container not found' });
        }

        const { container, info } = result;
        const oldLabels = info.Config.Labels || {};
        const routesJson = oldLabels['hydra.port_routes'] || '[]';

        let routes = [];
        try {
            routes = JSON.parse(routesJson);
        } catch (e) {
            console.error('[containers] Failed to parse port_routes:', e);
        }

        // Check if endpoint already exists
        if (routes.some(r => r.endpoint === endpoint)) {
            return res.status(400).json({ success: false, message: 'Endpoint already exists' });
        }

        // Check if port already in use
        if (routes.some(r => r.port === port)) {
            return res.status(400).json({ success: false, message: 'Port already in use by another endpoint' });
        }

        // Add new route
        const newRoute = { endpoint, port };
        routes.push(newRoute);

        // Update container labels (for persistence) without recreating the container
        // We need to update the label by recreating the container, but we can do it quickly
        // Actually, Docker doesn't support updating labels without recreating
        // So we update the label in memory and write to Traefik config file

        // For label persistence, we need to recreate the container
        // But per the requirement, we should NOT recreate - just update Traefik config
        // Labels will be lost on container restart, but routes persist via Traefik file

        // Update Traefik config file (this takes effect immediately)
        await writeTraefikConfig(username, routes);

        // Store routes in a file inside the container for persistence
        // This is a workaround since we can't update Docker labels without recreating
        try {
            const routesData = JSON.stringify(routes);
            const exec = await container.exec({
                Cmd: ['sh', '-c', `echo '${routesData}' > /home/student/.hydra_routes`],
                AttachStdout: true,
                AttachStderr: true
            });
            await exec.start({ Detach: false, Tty: false });
        } catch (e) {
            console.warn('[containers] Failed to persist routes inside container:', e.message);
        }

        const host = 'hydra.newpaltz.edu';
        const publicBase = (process.env.PUBLIC_STUDENTS_BASE || `https://${host}/students`).replace(/\/$/, '');

        return res.json({
            success: true,
            route: {
                ...newRoute,
                url: `${publicBase}/${username}/${endpoint}/`
            }
        });
    } catch (err) {
        console.error('[containers] add route error:', err);
        return res.status(500).json({ success: false, message: 'Failed to add route' });
    }
});

// Delete a port route
// DELETE /dashboard/api/containers/routes/:endpoint
// Update a custom route
// PATCH /dashboard/api/containers/routes/:endpoint
// Accepts: { public?: boolean, startCommand?: string|null, stripPrefix?: boolean }
router.patch('/routes/:endpoint', async (req, res) => {
    try {
        if (!req.isAuthenticated?.() || !req.user?.email) {
            return res.status(401).json({ success: false, message: 'Not authenticated' });
        }

        const endpoint = String(req.params.endpoint || '').trim().toLowerCase();
        if (!/^[a-z0-9-]{1,40}$/.test(endpoint)) {
            return res.status(400).json({ success: false, message: 'Invalid endpoint name (alphanumeric and hyphens only)' });
        }
        const username = String(req.user.email).split('@')[0];

        if (!runtimeConfig.isKubernetes()) {
            return res.status(501).json({ success: false, message: 'Route editing not supported in Docker mode' });
        }

        const { updateCustomRoute, getCustomRoutesFromDB } = require('../services/db-init');
        const dbUpdates = {};
        let needsIngressRefresh = false;

        // Handle public toggle
        if (typeof req.body.public === 'boolean') {
            dbUpdates.is_public = req.body.public;
            needsIngressRefresh = true;
        }

        // Handle stripPrefix toggle
        if (typeof req.body.stripPrefix === 'boolean') {
            dbUpdates.strip_prefix = req.body.stripPrefix;
            needsIngressRefresh = true;
        }

        // Handle startCommand update
        if (req.body.startCommand !== undefined) {
            const cmd = req.body.startCommand ? String(req.body.startCommand).trim() : null;
            if (cmd && cmd.length > 500) {
                return res.status(400).json({ success: false, message: 'Start command too long (max 500 chars)' });
            }
            if (cmd && /[\x00-\x08\x0e-\x1f]/.test(cmd)) {
                return res.status(400).json({ success: false, message: 'Start command contains invalid characters' });
            }
            dbUpdates.start_command = cmd;

            // Update supervisor.d config in pod
            const k8sClient = require('../services/k8s-client');
            const namespace = runtimeConfig.k8s.namespace;
            try {
                if (cmd) {
                    await k8sContainers.writeSupervisorConfig(namespace, username, endpoint, cmd);
                    await k8sClient.execInPod(`student-${username}`, ['sh', '-c', 'supervisorctl reread && supervisorctl update'], 'student', namespace);
                } else {
                    // Remove supervisor config if command cleared
                    await k8sClient.execInPod(`student-${username}`, ['sh', '-c', `rm -f /home/student/supervisor.d/${endpoint}.conf && supervisorctl reread && supervisorctl update`], 'student', namespace);
                }
            } catch (e) {
                // Non-fatal — pod may not be running
            }
        }

        if (Object.keys(dbUpdates).length === 0) {
            return res.status(400).json({ success: false, message: 'No fields to update' });
        }

        await updateCustomRoute(username, endpoint, dbUpdates);

        // Refresh IngressRoute if public or stripPrefix changed
        if (needsIngressRefresh) {
            const isPublic = typeof req.body.public === 'boolean' ? req.body.public : undefined;
            if (isPublic !== undefined) {
                await k8sContainers.updateRoute(username, endpoint, isPublic);
            } else {
                // stripPrefix changed — need to rebuild IngressRoute
                await k8sContainers.startContainer(username);
            }
        }

        const routes = await getCustomRoutesFromDB(username);
        const updated = routes.find(r => r.endpoint === endpoint);
        return res.json({ success: true, route: updated });
    } catch (err) {
        console.error('[containers] route update error:', err);
        return res.status(500).json({ success: false, message: err.message || 'Failed to update route' });
    }
});

router.delete('/routes/:endpoint', async (req, res) => {
    try {
        if (!req.isAuthenticated?.() || !req.user?.email) {
            return res.status(401).json({ success: false, message: 'Not authenticated' });
        }

        const endpoint = String(req.params.endpoint || '').trim().toLowerCase();
        if (!/^[a-z0-9-]{1,40}$/.test(endpoint)) {
            return res.status(400).json({ success: false, message: 'Invalid endpoint name (alphanumeric and hyphens only)' });
        }

        if (RESERVED_ENDPOINTS.includes(endpoint)) {
            return res.status(400).json({ success: false, message: 'Cannot delete reserved endpoint' });
        }

        const username = String(req.user.email).split('@')[0];

        // ========== KUBERNETES MODE ==========
        if (runtimeConfig.isKubernetes()) {
            try {
                await k8sContainers.removeRoute(username, endpoint);
                return res.json({ success: true });
            } catch (err) {
                if (err.message.includes('not found')) {
                    return res.status(404).json({ success: false, message: 'Endpoint not found' });
                }
                throw err;
            }
        }

        // ========== DOCKER MODE ==========
        const result = await getStudentContainer(username);

        if (!result) {
            return res.status(404).json({ success: false, message: 'Container not found' });
        }

        const { container, info } = result;
        const oldLabels = info.Config.Labels || {};
        const routesJson = oldLabels['hydra.port_routes'] || '[]';

        let routes = [];
        try {
            routes = JSON.parse(routesJson);
        } catch (e) {
            console.error('[containers] Failed to parse port_routes:', e);
        }

        // Check if endpoint exists
        const routeIndex = routes.findIndex(r => r.endpoint === endpoint);
        if (routeIndex === -1) {
            return res.status(404).json({ success: false, message: 'Endpoint not found' });
        }

        // Remove route
        routes.splice(routeIndex, 1);

        // Update Traefik config file (this takes effect immediately)
        await writeTraefikConfig(username, routes);

        // Store routes in a file inside the container for persistence
        try {
            const routesData = JSON.stringify(routes);
            const exec = await container.exec({
                Cmd: ['sh', '-c', `echo '${routesData}' > /home/student/.hydra_routes`],
                AttachStdout: true,
                AttachStderr: true
            });
            await exec.start({ Detach: false, Tty: false });
        } catch (e) {
            console.warn('[containers] Failed to persist routes inside container:', e.message);
        }

        return res.json({ success: true });
    } catch (err) {
        console.error('[containers] delete route error:', err);
        return res.status(500).json({ success: false, message: 'Failed to delete route' });
    }
});

// Discover services from supervisor.d configs
// POST /dashboard/api/containers/discover-services
router.post('/discover-services', async (req, res) => {
    try {
        if (!req.isAuthenticated?.() || !req.user?.email) {
            return res.status(401).json({ success: false, message: 'Not authenticated' });
        }

        const username = String(req.user.email).split('@')[0];
        const host = 'hydra.newpaltz.edu';
        const publicBase = (process.env.PUBLIC_STUDENTS_BASE || `https://${host}/students`).replace(/\/$/, '');

        // ========== KUBERNETES MODE ==========
        if (runtimeConfig.isKubernetes()) {
            const status = await k8sContainers.getContainerStatus(username);
            if (!status.exists || !status.running) {
                return res.status(400).json({ success: false, message: 'Container not running' });
            }

            // Read all supervisor.d conf files via kubectl exec
            const { execSync } = require('child_process');
            let output;
            try {
                output = execSync(
                    `KUBECONFIG=/etc/rancher/rke2/rke2.yaml /var/lib/rancher/rke2/bin/kubectl exec student-${username} -n hydra-students -c student -- sh -c 'for f in /home/student/supervisor.d/*.conf; do [ -f "$f" ] && echo "---FILE:$f" && cat "$f"; done'`,
                    { timeout: 10000, encoding: 'utf8' }
                );
            } catch (e) {
                output = '';
            }

            // Parse output for hydra comments
            const discoveredServices = [];
            const blocks = output.split('---FILE:').filter(Boolean);
            for (const block of blocks) {
                const lines = block.split('\n');
                const file = lines[0].trim();
                const content = lines.slice(1).join('\n');

                const portMatch = content.match(/^#\s*hydra\.port\s*=\s*(\d+)/m);
                const endpointMatch = content.match(/^#\s*hydra\.endpoint\s*=\s*(\S+)/m);

                if (portMatch && endpointMatch) {
                    discoveredServices.push({
                        file,
                        endpoint: endpointMatch[1].toLowerCase(),
                        port: parseInt(portMatch[1], 10)
                    });
                }
            }

            // Check existing routes
            const existingRoutes = await k8sContainers.getRoutes(username);

            return res.json({
                success: true,
                services: discoveredServices.map(s => ({
                    name: s.file.split('/').pop().replace('.conf', ''),
                    ...s,
                    url: `${publicBase}/${username}/${s.endpoint}/`,
                    alreadyRouted: existingRoutes.some(r => r.endpoint === s.endpoint || r.port === s.port)
                })),
                registered: []
            });
        }

        // ========== DOCKER MODE ==========
        const autoRegister = req.body?.autoRegister === true;
        const result = await getStudentContainer(username);

        if (!result) {
            return res.status(404).json({ success: false, message: 'Container not found' });
        }

        const { container, info } = result;

        if (!info.State.Running) {
            return res.status(400).json({ success: false, message: 'Container not running' });
        }

        // List files in /home/student/supervisor.d/
        const listExec = await container.exec({
            Cmd: ['sh', '-c', 'ls -1 /home/student/supervisor.d/*.conf 2>/dev/null || true'],
            AttachStdout: true,
            AttachStderr: true
        });

        const listStream = await listExec.start({ Detach: false, Tty: false });
        let listOutput = '';
        listStream.on('data', (chunk) => {
            if (chunk.length > 8) {
                listOutput += chunk.slice(8).toString('utf8');
            }
        });

        await new Promise((resolve, reject) => {
            listStream.on('end', resolve);
            listStream.on('error', reject);
        });

        const confFiles = listOutput.trim().split('\n').filter(f => f.endsWith('.conf'));
        const discoveredServices = [];

        // Read each conf file and parse hydra comments
        for (const confFile of confFiles) {
            const readExec = await container.exec({
                Cmd: ['cat', confFile],
                AttachStdout: true,
                AttachStderr: true
            });

            const readStream = await readExec.start({ Detach: false, Tty: false });
            let fileContent = '';
            readStream.on('data', (chunk) => {
                if (chunk.length > 8) {
                    fileContent += chunk.slice(8).toString('utf8');
                }
            });

            await new Promise((resolve, reject) => {
                readStream.on('end', resolve);
                readStream.on('error', reject);
            });

            // Parse for hydra.port and hydra.endpoint comments
            const portMatch = fileContent.match(/^#\s*hydra\.port\s*=\s*(\d+)/m);
            const endpointMatch = fileContent.match(/^#\s*hydra\.endpoint\s*=\s*(\S+)/m);

            if (portMatch && endpointMatch) {
                const port = parseInt(portMatch[1], 10);
                const endpoint = endpointMatch[1].toLowerCase();

                discoveredServices.push({
                    file: confFile,
                    endpoint,
                    port
                });
            }
        }

        // Optionally auto-register discovered services
        const registered = [];
        if (autoRegister && discoveredServices.length > 0) {
            const labels = info.Config.Labels || {};
            const routesJson = labels['hydra.port_routes'] || '[]';
            let routes = [];
            try {
                routes = JSON.parse(routesJson);
            } catch (e) {
                console.error('[containers] Failed to parse port_routes:', e);
            }

            for (const service of discoveredServices) {
                // Skip if already registered or reserved
                if (routes.some(r => r.endpoint === service.endpoint || r.port === service.port)) {
                    continue;
                }
                if (RESERVED_ENDPOINTS.includes(service.endpoint) || RESERVED_PORTS.includes(service.port)) {
                    continue;
                }

                routes.push({ endpoint: service.endpoint, port: service.port });
                registered.push(service);
            }

            // Update Traefik config if we registered new routes
            if (registered.length > 0) {
                await writeTraefikConfig(username, routes);

                // Store routes in a file inside the container for persistence
                try {
                    const routesData = JSON.stringify(routes);
                    const exec = await container.exec({
                        Cmd: ['sh', '-c', `echo '${routesData}' > /home/student/.hydra_routes`],
                        AttachStdout: true,
                        AttachStderr: true
                    });
                    await exec.start({ Detach: false, Tty: false });
                } catch (e) {
                    console.warn('[containers] Failed to persist routes inside container:', e.message);
                }
            }
        }

        // Get existing routes to check which services are already routed
        let existingRoutes = [];
        try {
            const routesExec = await container.exec({
                Cmd: ['sh', '-c', 'cat /home/student/.hydra_routes 2>/dev/null || echo "[]"'],
                AttachStdout: true,
                AttachStderr: true
            });
            const routesStream = await routesExec.start({ Detach: false, Tty: false });
            let routesOutput = '';
            routesStream.on('data', (chunk) => {
                if (chunk.length > 8) {
                    routesOutput += chunk.slice(8).toString('utf8');
                }
            });
            await new Promise((resolve) => routesStream.on('end', resolve));
            existingRoutes = JSON.parse(routesOutput.trim()) || [];
        } catch (e) {
            // Ignore parse errors
        }

        return res.json({
            success: true,
            services: discoveredServices.map(s => ({
                name: s.file.split('/').pop().replace('.conf', ''),
                ...s,
                url: `${publicBase}/${username}/${s.endpoint}/`,
                alreadyRouted: existingRoutes.some(r => r.endpoint === s.endpoint || r.port === s.port)
            })),
            registered: registered.map(s => ({
                ...s,
                url: `${publicBase}/${username}/${s.endpoint}/`
            }))
        });
    } catch (err) {
        console.error('[containers] discover-services error:', err);
        return res.status(500).json({ success: false, message: 'Failed to discover services' });
    }
});

// Stream logs (SSE)
// GET /dashboard/api/containers/logs/stream
router.get('/logs/stream', async (req, res) => {
    try {
        if (!req.isAuthenticated?.() || !req.user?.email) {
            return res.status(401).end();
        }

        const username = String(req.user.email).split('@')[0];

        // ========== KUBERNETES MODE ==========
        if (runtimeConfig.isKubernetes()) {
            res.setHeader('Content-Type', 'text/event-stream');
            res.setHeader('Cache-Control', 'no-cache');
            res.setHeader('Connection', 'keep-alive');

            const podName = `student-${username}`;
            const namespace = runtimeConfig.k8s?.namespace || 'hydra-students';

            try {
                // Send recent logs first
                const logs = await k8sContainers.getContainerLogs(username, 200);
                logs.split('\n').forEach(line => {
                    if (line) res.write(`data: ${line}\n\n`);
                });

                // Then follow new logs via K8s Log API
                const k8sClient = require('../services/k8s-client');
                const { PassThrough } = require('stream');
                const logStream = new PassThrough();

                let buffer = '';
                logStream.on('data', (chunk) => {
                    buffer += chunk.toString();
                    const lines = buffer.split('\n');
                    buffer = lines.pop();
                    lines.forEach(line => {
                        if (line) res.write(`data: ${line}\n\n`);
                    });
                });
                logStream.on('end', () => {
                    res.write(`data: [Stream ended]\n\n`);
                    res.end();
                });

                const logReq = await k8sClient.followPodLogs(podName, namespace, 'student', logStream);

                req.on('close', () => {
                    try { logReq.abort(); } catch (e) {}
                    try { logStream.destroy(); } catch (e) {}
                });
                return;
            } catch (e) {
                res.write(`data: [Unable to fetch logs: ${e.message}]\n\n`);
            }

            res.write(`data: [Log streaming ended - refresh for new logs]\n\n`);
            res.end();
            return;
        }

        // ========== DOCKER MODE ==========
        const result = await getStudentContainer(username);

        if (!result) {
            return res.status(404).end();
        }

        const { container } = result;

        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');

        const logStream = await container.logs({
            follow: true, stdout: true, stderr: true, tail: 200
        });

        // Use demuxStream to properly handle Docker's multiplexed stream
        const stdout = {
            write: (chunk) => {
                const lines = chunk.toString('utf8').split(/\r?\n/);
                lines.forEach(line => {
                    if (line) res.write(`data: ${line}\n\n`);
                });
            }
        };
        const stderr = {
            write: (chunk) => {
                const lines = chunk.toString('utf8').split(/\r?\n/);
                lines.forEach(line => {
                    if (line) res.write(`data: [stderr] ${line}\n\n`);
                });
            }
        };

        docker.modem.demuxStream(logStream, stdout, stderr);

        logStream.on('end', () => res.end());
        logStream.on('error', () => res.end());
        req.on('close', () => {
            try { logStream.destroy(); } catch { }
        });
    } catch (err) {
        console.error('[containers] logs stream error:', err);
        try { res.status(500).end(); } catch { }
    }
});

// Wipe and recreate student container
// POST /dashboard/api/containers/wipe
router.post('/wipe', async (req, res) => {
    try {
        if (!req.isAuthenticated?.() || !req.user?.email) {
            return res.status(401).json({ success: false, message: 'Not authenticated' });
        }

        const username = String(req.user.email).split('@')[0];

        // ========== KUBERNETES MODE ==========
        if (runtimeConfig.isKubernetes()) {
            // Wipe all data and recreate
            await k8sContainers.wipeContainer(username);

            // Read quota for proper resource allocation on recreate
            const { getOrCreateUserQuota } = require('../services/db-init');
            const quota = await getOrCreateUserQuota(username, req.user.email);

            // Re-initialize container with quota-based config
            const result = await k8sContainers.initContainer(username, req.user.email, {
                preset: req.body.preset || 'conservative',
                target_node: req.body.target_node || 'hydra',
                storage_gb: quota.storage_gb || resourceConfig.defaults.storage_gb,
                memory_mb: (quota.max_memory_gb || 4) * 1024,
                cpus: quota.max_cpus || resourceConfig.defaults.cpus,
                gpu_count: quota.gpu_access_approved ? (req.body.gpu_count || 0) : 0,
                jupyter_approved: !!quota.jupyter_execution_approved,
                jenkins_approved: true
            });

            const host = process.env.HOSTNAME || 'hydra.newpaltz.edu';
            const publicBase = (process.env.PUBLIC_STUDENTS_BASE || `https://${host}/students`).replace(/\/$/, '');

            return res.json({
                success: true,
                message: 'Container wiped and recreated',
                name: result.name,
                vscodeUrl: `${publicBase}/${username}/vscode/`,
                jupyterUrl: `${publicBase}/${username}/jupyter/`,
                password: result.password
            });
        }

        // ========== DOCKER MODE ==========
        const containerName = `student-${username}`;
        const volumeName = `hydra-vol-${username}`;

        // 1. Destroy existing container and volume
        const existing = await getStudentContainer(username);
        if (existing) {
            const { container } = existing;
            try {
                await container.stop({ t: 10 });
            } catch (_e) { /* ignore */ }
            await container.remove({ force: true, v: true });
        }

        try {
            const volume = docker.getVolume(volumeName);
            await volume.remove({ force: true });
        } catch (e) {
            console.warn(`[containers] Failed to remove volume ${volumeName} during wipe:`, e.message);
        }

        // Delete Traefik config file
        await deleteTraefikConfig(username);

        // Remove sshpiper config (will be recreated with new container)
        await removeSSHPiperConfig(username);

        // 2. Re-initialize container (logic copied and adapted from /init)
        const studentNetworkName = `hydra-student-${username}`;
        const host = 'hydra.newpaltz.edu';

        // Ensure networks exist
        await ensureNetwork(MAIN_NETWORK);
        await ensureNetwork(studentNetworkName);

        // Ensure volume exists
        await ensureVolume(volumeName, username);

        // Try to ensure shared directory exists (best effort)
        await ensureSharedDir();

        // Default routes for code-server and jupyter
        const defaultRoutes = [
            { endpoint: 'vscode', port: CODE_SERVER_PORT },
            { endpoint: 'jupyter', port: JUPYTER_PORT }
        ];

        // Base labels (no Traefik labels - using file provider instead)
        const labels = {
            'hydra.managed_by': 'hydra-saml-auth',
            'hydra.owner': username,
            'hydra.ownerEmail': req.user.email,
            'hydra.port_routes': JSON.stringify(defaultRoutes),
            'hydra.created_at': new Date().toISOString()
        };

        // Check if image exists locally, if not try to pull it
        const imagePresent = await imageExists(STUDENT_IMAGE);
        if (!imagePresent) {
            try {
                await pullImage(STUDENT_IMAGE);
            } catch (err) {
                console.error('[containers] Failed to pull student image:', err);
                return res.status(500).json({
                    success: false,
                    message: 'Student container image not found. Please build it locally with: docker build -t hydra-student-container:latest .'
                });
            }
        }

        // Build mounts array - shared dir is optional
        const mounts = [
            {
                Type: 'volume',
                Source: volumeName,
                Target: '/home/student'
            }
        ];

        // Only add shared mount if enabled and directory exists
        if (shouldMountSharedDir()) {
            mounts.push({
                Type: 'bind',
                Source: SHARED_DIR,
                Target: SHARED_MOUNT_TARGET,
                ReadOnly: true
            });
        }

        // Create container
        const newContainer = await docker.createContainer({
            name: containerName,
            Hostname: containerName,
            Image: STUDENT_IMAGE,
            Labels: labels,
            Env: [
                `USERNAME=${username}`,
                `HOME=/home/student`
            ],
            HostConfig: {
                NetworkMode: MAIN_NETWORK,
                RestartPolicy: { Name: 'unless-stopped' },
                Mounts: mounts,
                Memory: resourceConfig.memoryToBytes(resourceConfig.defaults.memory_gb),
                NanoCpus: resourceConfig.cpusToNanoCpus(resourceConfig.defaults.cpus),
                // SECURITY WARNING: Privileged mode allows container escape!
                // See docs/SECURITY_VULNERABILITIES.md for details
                Privileged: process.env.DOCKER_IN_DOCKER_ENABLED === 'true',
                // Add PID limit to prevent fork bombs
                PidsLimit: 512
            }
        });

        // Connect to student network
        const studentNet = docker.getNetwork(studentNetworkName);
        await studentNet.connect({ Container: containerName });

        // Start container
        await newContainer.start();

        // Write Traefik config file for routing
        await writeTraefikConfig(username, defaultRoutes);

        // Create sshpiper config for new container
        await createSSHPiperConfig(username);

        return res.json({ success: true, message: 'Container wiped and recreated' });

    } catch (err) {
        console.error('[containers] wipe error:', err);
        return res.status(500).json({ success: false, message: 'Failed to wipe and recreate container' });
    }
});

// Delete student container (admin only or self-destruct)
// DELETE /dashboard/api/containers/destroy
router.delete('/destroy', async (req, res) => {
    try {
        if (!req.isAuthenticated?.() || !req.user?.email) {
            return res.status(401).json({ success: false, message: 'Not authenticated' });
        }

        const username = String(req.user.email).split('@')[0];

        // Kubernetes mode - use K8s container service
        if (runtimeConfig.isKubernetes()) {
            try {
                await k8sContainers.wipeContainer(username);
                return res.json({ success: true, message: 'Container and data destroyed' });
            } catch (err) {
                if (err.statusCode === 404 || err.message?.includes('not found')) {
                    return res.json({ success: true, message: 'Container does not exist' });
                }
                throw err;
            }
        }

        // Docker mode - existing logic
        const result = await getStudentContainer(username);

        if (!result) {
            // Clean up Traefik config even if container doesn't exist
            await deleteTraefikConfig(username);
            await removeSSHPiperConfig(username);
            return res.json({ success: true, message: 'Container does not exist' });
        }

        const { container } = result;
        const volumeName = `hydra-vol-${username}`;

        try {
            await container.stop({ t: 10 });
        } catch (_e) { }

        await container.remove({ force: true, v: true });

        // Remove volume
        try {
            const volume = docker.getVolume(volumeName);
            await volume.remove({ force: true });
        } catch (e) {
            console.warn('[containers] Failed to remove volume:', e.message);
        }

        // Delete Traefik config file
        await deleteTraefikConfig(username);

        // Remove sshpiper config
        await removeSSHPiperConfig(username);

        return res.json({ success: true });
    } catch (err) {
        console.error('[containers] destroy error:', err);
        return res.status(500).json({ success: false, message: 'Failed to destroy container' });
    }
});

// SUPERVISOR-STATUS-START
// GET /supervisor/status — return supervisor program status (running/stopped/etc) for the user's pod
router.get('/supervisor/status', async (req, res) => {
    try {
        if (!req.isAuthenticated?.() || !req.user?.email) {
            return res.status(401).json({ programs: [], unreachable: true });
        }
        const username = String(req.user.email).split('@')[0];
        const runtimeConfig = require('../config/runtime');
        const k8sClient = require('../services/k8s-client');
        const namespace = runtimeConfig.k8s?.namespace || 'hydra-students';

        let raw;
        try {
            raw = await k8sClient.execInPod(
                `student-${username}`,
                ['sh', '-c', 'sudo -n supervisorctl status 2>/dev/null || supervisorctl status'],
                'student',
                namespace
            );
        } catch (e) {
            return res.json({ programs: [], unreachable: true });
        }

        const text = (typeof raw === 'string') ? raw : (raw?.stdout || raw?.output || '');
        const programs = [];
        for (const line of String(text).split('\n')) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            // Format: "name STATE pid 1234, uptime 0:01:23" OR "name STOPPED Not started"
            const m = trimmed.match(/^(\S+)\s+(\S+)(?:\s+(.*))?$/);
            if (!m) continue;
            const [, name, state, info = ''] = m;
            const pidMatch = info.match(/pid\s+(\d+)/);
            const uptimeMatch = info.match(/uptime\s+([\d:]+)/);
            programs.push({
                name,
                state,
                pid: pidMatch ? parseInt(pidMatch[1], 10) : null,
                uptime: uptimeMatch ? uptimeMatch[1] : null,
                info
            });
        }
        return res.json({ programs, unreachable: false });
    } catch (err) {
        console.error('[containers] supervisor/status error:', err.message);
        return res.json({ programs: [], unreachable: true });
    }
});
// SUPERVISOR-STATUS-END

module.exports = router;
