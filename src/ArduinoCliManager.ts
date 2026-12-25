import * as vscode from 'vscode';
import { exec, spawn, ChildProcess } from 'child_process';
import { promisify } from 'util';
import * as path from 'path';
import * as fsPromises from 'fs/promises';
import * as fs from 'fs';
import * as https from 'https';
import * as net from 'net';
import * as os from 'os';

const execAsync = promisify(exec);

// mDNS discovery queries every 30 seconds; this allows three attempts.
const NETWORK_DISCOVERY_TIMEOUT = '70s';

export type OutdatedItem = {
    id: string;
    name: string;
    installedVersion: string;
    latestVersion: string;
};

export class ArduinoCliManager {
    constructor(
        private context: vscode.ExtensionContext,
        private outputChannel: vscode.OutputChannel
    ) {}

    public async initialize(): Promise<void> {
        this.outputChannel.appendLine('[Setup] Checking for arduino-cli...');

        try {
            const config = vscode.workspace.getConfiguration('vs-arduino');
            const configuredPath = config.get<string>('arduinoCliPath');

            if (configuredPath) {
                this.outputChannel.appendLine(`[Setup] Configured arduino-cli path found: ${configuredPath}`);
                await this.verifyCliPath(configuredPath);
                return;
            }

            this.outputChannel.appendLine('[Setup] Checking system PATH for arduino-cli...');
            const { stdout } = await execAsync('arduino-cli version');
            this.outputChannel.appendLine(`[Setup] Found arduino-cli in PATH: ${stdout.trim()}`);

            await config.update('arduinoCliPath', 'arduino-cli', vscode.ConfigurationTarget.Global);
            this.outputChannel.appendLine('[Setup] Saved "arduino-cli" to workspace configuration.');

        } catch (error) {
            this.outputChannel.appendLine('[Setup] arduino-cli not found in PATH or configured path is invalid.');
            await this.promptUserForCli();
        }
    }

    private async verifyCliPath(cliPath: string): Promise<void> {
        try {
            const { stdout } = await execAsync(`"${cliPath}" version`);
            this.outputChannel.appendLine(`[Setup] arduino-cli verified successfully: ${stdout.trim()}`);
        } catch (error) {
            this.outputChannel.appendLine(`[Setup] Configured arduino-cli path is invalid: ${cliPath}`);
            throw error;
        }
    }

    private async promptUserForCli(): Promise<void> {
        const downloadOption = 'Download Automatically';
        const browseOption = 'Browse...';

        const choice = await vscode.window.showInformationMessage(
            'arduino-cli was not found. How would you like to configure it?',
            downloadOption,
            browseOption
        );

        if (choice === downloadOption) {
            await this.downloadArduinoCli();
        } else if (choice === browseOption) {
            await this.browseForArduinoCli();
        } else {
            this.outputChannel.appendLine('[Setup] arduino-cli configuration skipped by user.');
        }
    }

    private getReleaseFileName(version: string): string {
        const platform = os.platform();
        const arch = os.arch();
        let osStr = '';
        let archStr = '';
        let ext = '';

        if (platform === 'win32') {
            osStr = 'Windows';
            ext = '.zip';
            if (arch === 'x64') {
                archStr = '64bit';
            } else if (arch === 'ia32') {
                archStr = '32bit';
            } else if (arch === 'arm64') {
                archStr = 'ARM64';
            } else {
                archStr = '64bit';
            }
        } else if (platform === 'darwin') {
            osStr = 'macOS';
            ext = '.tar.gz';
            if (arch === 'arm64') {
                archStr = 'ARM64';
            } else {
                archStr = '64bit';
            }
        } else if (platform === 'linux') {
            osStr = 'Linux';
            ext = '.tar.gz';
            if (arch === 'x64') {
                archStr = '64bit';
            } else if (arch === 'ia32') {
                archStr = '32bit';
            } else if (arch === 'arm64') {
                archStr = 'ARM64';
            } else if (arch === 'arm') {
                archStr = 'ARMv7';
            } else {
                archStr = '64bit';
            }
        } else {
            throw new Error(`Unsupported platform: ${platform}`);
        }

        return `arduino-cli_${version}_${osStr}_${archStr}${ext}`;
    }

    private getLatestVersion(): Promise<string> {
        return new Promise((resolve, reject) => {
            const options = {
                hostname: 'api.github.com',
                path: '/repos/arduino/arduino-cli/releases/latest',
                headers: {
                    'User-Agent': 'vs-arduino-extension'
                }
            };

            https.get(options, (res) => {
                if (res.statusCode !== 200) {
                    return reject(new Error(`Status code: ${res.statusCode}`));
                }

                let body = '';
                res.on('data', (chunk) => body += chunk);
                res.on('end', () => {
                    try {
                        const json = JSON.parse(body);
                        const tag = json.tag_name;
                        const version = tag.startsWith('v') ? tag.substring(1) : tag;
                        resolve(version);
                    } catch (e) {
                        reject(e);
                    }
                });
            }).on('error', (err) => reject(err));
        });
    }

    private async downloadArduinoCli(): Promise<void> {
        this.outputChannel.appendLine('[Setup] Downloading arduino-cli...');

        try {
            const extensionFolder = this.context.globalStorageUri.fsPath;
            await fsPromises.mkdir(extensionFolder, { recursive: true });

            let version = '1.5.1';
            try {
                this.outputChannel.appendLine('[Setup] Fetching latest arduino-cli version from GitHub API...');
                version = await this.getLatestVersion();
                this.outputChannel.appendLine(`[Setup] Latest version found: ${version}`);
            } catch (e) {
                this.outputChannel.appendLine(`[Setup] Failed to fetch latest version, falling back to stable ${version}. Error: ${e}`);
            }

            const archiveName = this.getReleaseFileName(version);
            const archivePath = path.join(extensionFolder, archiveName);
            const downloadUrl = `https://github.com/arduino/arduino-cli/releases/download/v${version}/${archiveName}`;

            this.outputChannel.appendLine(`[Setup] Downloading from: ${downloadUrl}`);
            vscode.window.showInformationMessage(`Downloading arduino-cli v${version}...`);
            await this.downloadFile(downloadUrl, archivePath);
            this.outputChannel.appendLine(`[Setup] Downloaded archive to: ${archivePath}`);

            this.outputChannel.appendLine('[Setup] Extracting archive...');
            const isWindows = os.platform() === 'win32';
            if (isWindows) {
                const cmd = `powershell.exe -NoProfile -Command "Expand-Archive -Path '${archivePath.replace(/'/g, "''")}' -DestinationPath '${extensionFolder.replace(/'/g, "''")}' -Force"`;
                await execAsync(cmd);
            } else {
                const cmd = `tar -xzf "${archivePath}" -C "${extensionFolder}"`;
                await execAsync(cmd);
            }
            this.outputChannel.appendLine('[Setup] Extraction completed.');

            await fsPromises.unlink(archivePath).catch(() => {});

            const binaryName = isWindows ? 'arduino-cli.exe' : 'arduino-cli';
            const binaryPath = path.join(extensionFolder, binaryName);

            if (!isWindows) {
                await execAsync(`chmod +x "${binaryPath}"`);
            }

            this.outputChannel.appendLine('[Setup] Verifying extracted binary...');
            await this.verifyCliPath(binaryPath);

            const config = vscode.workspace.getConfiguration('vs-arduino');
            await config.update('arduinoCliPath', binaryPath, vscode.ConfigurationTarget.Global);
            this.outputChannel.appendLine(`[Setup] Configured arduinoCliPath: ${binaryPath}`);

            vscode.window.showInformationMessage(`arduino-cli v${version} installed and configured successfully!`);

        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            this.outputChannel.appendLine(`[Setup] Failed to install arduino-cli: ${errorMessage}`);
            vscode.window.showErrorMessage(`Failed to install arduino-cli: ${errorMessage}`);
        }
    }

    private downloadFile(url: string, dest: string): Promise<void> {
        return new Promise((resolve, reject) => {
            const file = fs.createWriteStream(dest);
            const options = {
                headers: {
                    'User-Agent': 'vs-arduino-extension'
                }
            };
            https.get(url, options, (response) => {
                if (response.statusCode === 301 || response.statusCode === 302) {
                    if (response.headers.location) {
                        file.close();
                        fs.unlink(dest, () => {
                            this.downloadFile(response.headers.location!, dest).then(resolve).catch(reject);
                        });
                        return;
                    } else {
                        file.close();
                        return reject(new Error('Redirected without location header'));
                    }
                }

                if (response.statusCode !== 200) {
                    file.close();
                    return reject(new Error(`Failed to download, status code: ${response.statusCode}`));
                }

                response.pipe(file);
                file.on('finish', () => {
                    file.close();
                    resolve();
                });
            }).on('error', (err) => {
                file.close();
                fsPromises.unlink(dest).catch(() => {});
                reject(err);
            });
        });
    }

    private async browseForArduinoCli(): Promise<void> {
        const uris = await vscode.window.showOpenDialog({
            canSelectMany: false,
            openLabel: 'Select arduino-cli executable',
            filters: os.platform() === 'win32' ? { 'Executables': ['exe'] } : undefined
        });

        if (uris && uris.length > 0) {
            const selectedPath = uris[0].fsPath;
            try {
                await this.verifyCliPath(selectedPath);

                const config = vscode.workspace.getConfiguration('vs-arduino');
                await config.update('arduinoCliPath', selectedPath, vscode.ConfigurationTarget.Global);

                this.outputChannel.appendLine(`[Setup] Saved custom path to configuration: ${selectedPath}`);
                vscode.window.showInformationMessage('arduino-cli configured successfully!');
            } catch (error) {
                vscode.window.showErrorMessage('Selected file is not a valid arduino-cli executable.');
            }
        } else {
            this.outputChannel.appendLine('[Setup] arduino-cli selection cancelled by user.');
        }
    }

    private async runCliCommandJson(args: string[]): Promise<any> {
        const configArg = await this.getConfigFileArg();
        return new Promise((resolve, reject) => {
            const config = vscode.workspace.getConfiguration('vs-arduino');
            const cliPath = config.get<string>('arduinoCliPath') || 'arduino-cli';
            const dataDir = config.get<string>('arduinoDataDir');

            const combinedArgs = [...configArg, ...args];
            const mappedArgs = combinedArgs.map(a => a.includes(' ') ? `"${a}"` : a);
            const env = dataDir ? { ...process.env, ARDUINO_DIRECTORIES_USER: dataDir } : process.env;
            const child = spawn(`"${cliPath}"`, mappedArgs, { shell: true, env });
            let stdoutStr = '';
            let stderrStr = '';

            child.stdout.on('data', (data: Buffer) => {
                stdoutStr += data.toString();
            });

            child.stderr.on('data', (data: Buffer) => {
                stderrStr += data.toString();
            });

            child.on('close', (code: number) => {
                if (code === 0) {
                    try {
                        const parsed = JSON.parse(stdoutStr);
                        resolve(parsed);
                    } catch (e) {
                        reject(new Error(`Failed to parse JSON: ${e}`));
                    }
                } else {
                    reject(new Error(`Command failed with exit code ${code}\n${stderrStr}`));
                }
            });

            child.on('error', (err: Error) => {
                reject(err);
            });
        });
    }

    private runner = {
        runCommand: async (args: string[]): Promise<{ stdout: string; stderr: string }> => {
            return this.runCliCommandStream(args);
        }
    };

    public async installBoard(pack: string, arch: string): Promise<void> {
        const args = ['core', 'install', `${pack}:${arch}`, ...this.getAdditionalUrlsArgs()];
        await this.runner.runCommand(args);
    }

    public async getBoardList(): Promise<any> {
        const args = ['board', 'listall', '--format', 'json', ...this.getAdditionalUrlsArgs()];
        const result = await this.runner.runCommand(args);
        return JSON.parse(result.stdout);
    }

    public async getBoardListAll(): Promise<any[]> {
        try {
            const additionalUrlsArgs = this.getAdditionalUrlsArgs();
            const data = await this.runCliCommandJson(['board', 'listall', ...additionalUrlsArgs, '--format', 'json']);
            return data.boards || [];
        } catch (error) {
            this.outputChannel.appendLine(`[CLI] Error getting board list: ${error}`);
            throw error;
        }
    }

    public async getProgrammers(fqbn: string): Promise<any[]> {
        try {
            const data = await this.runCliCommandJson(['board', 'details', '-b', fqbn, '--format', 'json']);
            return data.programmers || [];
        } catch (error) {
            this.outputChannel.appendLine(`[CLI] Error getting programmers: ${error}`);
            throw error;
        }
    }

    public async getDebugInfo(fqbn: string, sketchPath: string, programmer?: string, port?: string, buildPath?: string): Promise<any> {
        try {
            const args = ['debug', '--info', '--format', 'json', '-b', fqbn];
            if (programmer) { args.push('-P', programmer); }
            if (port) { args.push('-p', port); }
            if (buildPath) { args.push('--build-path', buildPath); }
            args.push(sketchPath);
            const data = await this.runCliCommandJson(args);
            return data;
        } catch (error) {
            this.outputChannel.appendLine(`[CLI] Error getting debug info: ${error}`);
            throw error;
        }
    }

    public async searchLibrary(query: string): Promise<any[]> {
        try {
            const args = ['lib', 'search', '--format', 'json'];
            if (query && query.trim() !== '') {
                args.splice(2, 0, query.trim());
            }
            const data = await this.runCliCommandJson(args);
            return data.libraries || [];
        } catch (error) {
            this.outputChannel.appendLine(`[CLI] Error searching library: ${error}`);
            throw error;
        }
    }

    public async searchCore(query: string): Promise<any[]> {
        try {
            const additionalUrlsArgs = this.getAdditionalUrlsArgs();
            const args = ['core', 'search', ...additionalUrlsArgs, '--format', 'json'];
            if (query && query.trim() !== '') {
                args.splice(2 + additionalUrlsArgs.length, 0, query.trim());
            }
            const data = await this.runCliCommandJson(args);
            return data?.platforms || [];
        } catch (error) {
            this.outputChannel.appendLine(`[CLI] Error searching core: ${error}`);
            throw error;
        }
    }

    public async getLibraryDetails(name: string): Promise<any> {
        try {
            const data = await this.runCliCommandJson(['lib', 'search', name, '--format', 'json']);
            const lib = (data.libraries || []).find((l: any) => l.name === name || (l.library && l.library.name === name));
            return lib;
        } catch (error) {
            this.outputChannel.appendLine(`[CLI] Error getting library details: ${error}`);
            throw error;
        }
    }

    public async getCoreDetails(name: string): Promise<any> {
        try {
            const additionalUrlsArgs = this.getAdditionalUrlsArgs();
            const data = await this.runCliCommandJson(['core', 'search', name, '--all', ...additionalUrlsArgs, '--format', 'json']);
            return Array.isArray(data) && data.length > 0 ? data[0] : data;
        } catch (error) {
            this.outputChannel.appendLine(`[CLI] Error getting core details: ${error}`);
            throw error;
        }
    }

    public async installLibrary(name: string, version?: string, token?: vscode.CancellationToken): Promise<void> {
        const pkg = version ? `${name}@${version}` : name;
        this.outputChannel.show(true);
        this.outputChannel.appendLine(`[Packages] Installing library ${pkg}...`);
        await this.runCliCommandStream(['lib', 'install', pkg], token);
    }

    public async installCore(name: string, version?: string, token?: vscode.CancellationToken): Promise<void> {
        const pkg = version ? `${name}@${version}` : name;
        const additionalUrlsArgs = this.getAdditionalUrlsArgs();
        this.outputChannel.show(true);
        this.outputChannel.appendLine(`[Packages] Installing core ${pkg}...`);
        await this.runCliCommandStream(['core', 'install', ...additionalUrlsArgs, pkg], token);
    }

    public async uninstallLibrary(name: string, token?: vscode.CancellationToken): Promise<void> {
        this.outputChannel.show(true);
        this.outputChannel.appendLine(`[Packages] Uninstalling library ${name}...`);
        await this.runCliCommandStream(['lib', 'uninstall', name], token);
    }

    public async uninstallCore(name: string, token?: vscode.CancellationToken): Promise<void> {
        this.outputChannel.show(true);
        this.outputChannel.appendLine(`[Packages] Uninstalling core ${name}...`);
        await this.runCliCommandStream(['core', 'uninstall', name], token);
    }

    public async listInstalledLibraries(): Promise<any[]> {
        try {
            const data = await this.runCliCommandJson(['lib', 'list', '--format', 'json']);
            return data.installed_libraries || [];
        } catch (error) {
            this.outputChannel.appendLine(`[CLI] Error getting installed libraries: ${error}`);
            throw error;
        }
    }

    public async listInstalledCores(): Promise<any[]> {
        try {
            const data = await this.runCliCommandJson(['core', 'list', '--format', 'json']);
            return data?.platforms || [];
        } catch (error) {
            this.outputChannel.appendLine(`[CLI] Error getting installed cores: ${error}`);
            throw error;
        }
    }

    public async getOutdated(): Promise<{ libraries: OutdatedItem[]; cores: OutdatedItem[] }> {
        try {
            const data = await this.runCliCommandJson(['outdated', '--format', 'json']);
            const cores: OutdatedItem[] = (data?.platforms || []).map((platform: any) => ({
                id: platform.id,
                name: platform.releases?.[platform.installed_version]?.name || platform.id,
                installedVersion: platform.installed_version || '',
                latestVersion: platform.latest_version || ''
            })).filter((item: OutdatedItem) => item.latestVersion && item.latestVersion !== item.installedVersion);

            const libraryEntries = data?.libraries || data?.installed_libraries || [];
            const libraries: OutdatedItem[] = libraryEntries.map((entry: any) => {
                const lib = entry.library ?? entry;
                return {
                    id: lib.name,
                    name: lib.name,
                    installedVersion: lib.version || '',
                    latestVersion: entry.release?.version || ''
                };
            }).filter((item: OutdatedItem) => item.latestVersion && item.latestVersion !== item.installedVersion);

            return { libraries, cores };
        } catch (error) {
            this.outputChannel.appendLine(`[CLI] Error checking for outdated packages: ${error}`);
            return { libraries: [], cores: [] };
        }
    }

    public async upgradeLibrary(name: string, token?: vscode.CancellationToken): Promise<void> {
        this.outputChannel.show(true);
        this.outputChannel.appendLine(`[Packages] Upgrading library ${name}...`);
        await this.runCliCommandStream(['lib', 'upgrade', name], token);
    }

    public async upgradeCore(id: string, token?: vscode.CancellationToken): Promise<void> {
        const additionalUrlsArgs = this.getAdditionalUrlsArgs();
        this.outputChannel.show(true);
        this.outputChannel.appendLine(`[Packages] Upgrading core ${id}...`);
        await this.runCliCommandStream(['core', 'upgrade', ...additionalUrlsArgs, id], token);
    }

    public async getLibraryExamples(name: string): Promise<any[]> {
        try {
            const data = await this.runCliCommandJson(['lib', 'examples', name, '--format', 'json']);
            return data?.examples || [];
        } catch (error) {
            this.outputChannel.appendLine(`[CLI] Error getting library examples: ${error}`);
            return [];
        }
    }

    public async getCoreExamples(coreId: string): Promise<any[]> {
        try {
            const data = await this.runCliCommandJson(['core', 'list', '--format', 'json']);
            const platform = (data?.platforms || []).find((p: any) => p.id === coreId);
            const release = platform?.releases?.[platform?.installed_version];
            const fqbn = (release?.boards || []).find((b: any) => b.fqbn)?.fqbn;
            if (!fqbn) {
                return [];
            }

            const result = await this.runCliCommandJson(['lib', 'examples', '-b', fqbn, '--format', 'json']);
            const [vendor, arch] = coreId.split(':');
            const marker = `/packages/${vendor}/hardware/${arch}/`.toLowerCase();

            return (result?.examples || []).filter((entry: any) => {
                const location = entry.library?.location;
                if (location !== 'platform' && location !== 'ref_platform') {
                    return false;
                }
                const installDir = String(entry.library?.install_dir || '').replace(/\\/g, '/').toLowerCase();
                return installDir.includes(marker);
            });
        } catch (error) {
            this.outputChannel.appendLine(`[CLI] Error getting core examples: ${error}`);
            return [];
        }
    }

    public async getSketchbookDir(): Promise<string | null> {
        try {
            const data = await this.runCliCommandJson(['config', 'dump', '--format', 'json']);
            const directories = data?.config?.directories ?? data?.directories;
            return directories?.user || null;
        } catch (error) {
            this.outputChannel.appendLine(`[CLI] Error getting sketchbook directory: ${error}`);
            return null;
        }
    }

    public async getReadmeContent(installDir: string): Promise<string | null> {
        if (!installDir) return null;
        try {
            const readmePath = path.join(installDir, 'README.md');
            await fsPromises.access(readmePath);
            const content = await fsPromises.readFile(readmePath, 'utf-8');
            return content;
        } catch (error) {
            return null;
        }
    }

    public async getConnectedPorts(): Promise<any[]> {
        try {
            const data = await this.runCliCommandJson(['board', 'list', '--format', 'json']);
            return data.detected_ports || [];
        } catch (error) {
            this.outputChannel.appendLine(`[CLI] Error getting ports: ${error}`);
            throw error;
        }
    }

    private _onConfigChanged = new vscode.EventEmitter<any>();
    public readonly onConfigChanged = this._onConfigChanged.event;

    public broadcastConfigChange(updatedConfig: any): void {
        this._onConfigChanged.fire(updatedConfig);
    }

    public async getConfig(): Promise<any> {
        const config = vscode.workspace.getConfiguration('vs-arduino');
        const board = config.get<string>('board') || '';
        return {
            port: config.get<string>('port') || '',
            fqbn: board,
            board: board,
            boardName: config.get<string>('boardName') || '',
            programmer: config.get<string>('programmer') || '',
            programmerName: config.get<string>('programmerName') || ''
        };
    }

    public async saveConfig(updatedConfig: any): Promise<void> {
        const config = vscode.workspace.getConfiguration('vs-arduino');
        if (updatedConfig.port !== undefined) {
            await config.update('port', updatedConfig.port, vscode.ConfigurationTarget.Global);
        }
        const fqbn = updatedConfig.fqbn !== undefined ? updatedConfig.fqbn : updatedConfig.board;
        if (fqbn !== undefined) {
            await config.update('board', fqbn, vscode.ConfigurationTarget.Global);
        }
        if (updatedConfig.boardName !== undefined) {
            await config.update('boardName', updatedConfig.boardName, vscode.ConfigurationTarget.Global);
        }
    }

    public async autoDetectBoard(port?: string): Promise<any> {
        try {
            const data = await this.runCliCommandJson(['board', 'list', '--format', 'json']);
            const ports = data.detected_ports || [];
            for (const p of ports) {
                if (!port || p.port?.address === port) {
                    if (p.matching_boards && p.matching_boards.length > 0) {
                        return {
                            fqbn: p.matching_boards[0].fqbn,
                            name: p.matching_boards[0].name
                        };
                    }
                }
            }
            return null;
        } catch (error) {
            return null;
        }
    }

    public async updatePort(newPort: string): Promise<void> {
        const currentConfig = await this.getConfig();
        const detectedBoard = await this.autoDetectBoard(newPort);
        
        let resolvedFqbn = currentConfig.fqbn;

        if (!resolvedFqbn && detectedBoard && detectedBoard.fqbn) {
            resolvedFqbn = detectedBoard.fqbn;
        }

        const updatedConfig = {
            ...currentConfig,
            port: newPort,
            fqbn: resolvedFqbn
        };

        await this.saveConfig(updatedConfig);
        this.broadcastConfigChange(updatedConfig);
    }

    public async updateBoard(fqbn: string): Promise<void> {
        const currentConfig = await this.getConfig();
        let boardName = currentConfig.boardName;
        try {
            const boards = await this.getBoardListAll();
            const matched = boards.find((b: any) => b.fqbn === fqbn);
            if (matched) {
                boardName = matched.name;
            }
        } catch (e) {
            // ignore if unable to query board list
        }
        const updatedConfig = {
            ...currentConfig,
            fqbn: fqbn,
            board: fqbn,
            boardName: boardName || fqbn
        };
        await this.saveConfig(updatedConfig);
        this.broadcastConfigChange(updatedConfig);
    }

    public async autoDetectBoardAndPort(): Promise<any> {
        try {
            const data = await this.runCliCommandJson(['board', 'list', '--format', 'json']);
            const ports = data.detected_ports || [];
            for (const p of ports) {
                if (p.matching_boards && p.matching_boards.length > 0) {
                    return {
                        port: p.port.address,
                        boardFqbn: p.matching_boards[0].fqbn,
                        boardName: p.matching_boards[0].name
                    };
                }
            }
            return null;
        } catch (error) {
            return null;
        }
    }

    public async getConfigFileArg(): Promise<string[]> {
        const pathsToCheck = [
            path.join(os.homedir(), '.arduinoIDE', 'arduino-cli.yaml'),
            path.join(os.homedir(), '.arduino15', 'arduino-cli.yaml'),
            os.platform() === 'win32' ? path.join(os.homedir(), 'AppData', 'Local', 'Arduino15', 'arduino-cli.yaml') : ''
        ];

        for (const p of pathsToCheck) {
            if (!p) continue;
            try {
                await fsPromises.stat(p);
                return ['--config-file', p];
            } catch (e) {

            }
        }
        return [];
    }

    public getAdditionalUrlsArgs(): string[] {
        const config = vscode.workspace.getConfiguration('vs-arduino');
        const urls = config.get<string[]>('additionalUrls') || [];
        const validUrls = urls.map(u => u.trim()).filter(u => u.length > 0);
        if (validUrls.length === 0) {
            return [];
        }
        return ['--additional-urls', validUrls.join(',')];
    }

    public async updateIndex(token?: vscode.CancellationToken): Promise<void> {
        const additionalUrlsArgs = this.getAdditionalUrlsArgs();
        this.outputChannel.show(true);
        this.outputChannel.appendLine('[Core] Updating package indexes...');
        await this.runCliCommandStream(['core', 'update-index', ...additionalUrlsArgs], token);
    }

    public async compile(fqbn: string, sketchPath: string, optimizeForDebug: boolean = false, buildPath?: string, token?: vscode.CancellationToken): Promise<{ stdout: string, stderr: string }> {
        const configArg = await this.getConfigFileArg();
        const additionalUrlsArgs = this.getAdditionalUrlsArgs();
        const args = ['compile', '--no-color', ...configArg, ...additionalUrlsArgs, '-b', fqbn, sketchPath];
        if (optimizeForDebug) { args.push('--optimize-for-debug'); }
        if (buildPath) { args.push('--build-path', buildPath); }

        const config = vscode.workspace.getConfiguration('vs-arduino');
        const sketchbookPath = config.get<string>('sketchbookPath');
        if (sketchbookPath) {
            args.push('--libraries', path.join(sketchbookPath, 'libraries'));
        }
        return this.runCliCommandStream(args, token);
    }

    public async upload(fqbn: string, port: string, sketchPath: string, token?: vscode.CancellationToken): Promise<void> {
        const configArg = await this.getConfigFileArg();
        const additionalUrlsArgs = this.getAdditionalUrlsArgs();
        const isNetworkPort = net.isIP(port) !== 0;
        const networkArgs = isNetworkPort ? ['--protocol', 'network', '--discovery-timeout', NETWORK_DISCOVERY_TIMEOUT] : [];
        const args = ['compile', '--upload', '--no-color', ...configArg, ...additionalUrlsArgs, '-b', fqbn, '-p', port, ...networkArgs, sketchPath];

        const config = vscode.workspace.getConfiguration('vs-arduino');
        const sketchbookPath = config.get<string>('sketchbookPath');
        if (sketchbookPath) {
            args.push('--libraries', path.join(sketchbookPath, 'libraries'));
        }

        if (isNetworkPort) {
            this.outputChannel.appendLine('[Upload] Network port: continuing in the terminal, where arduino-cli can ask for a password.');
            return this.runCliCommandInTerminal('Network Upload', args, token);
        }
        await this.runCliCommandStream(args, token);
    }

    // arduino-cli only prompts for upload fields, such as an OTA password, when stdin is a terminal.
    private async runCliCommandInTerminal(name: string, args: string[], token?: vscode.CancellationToken): Promise<void> {
        const config = vscode.workspace.getConfiguration('vs-arduino');
        const cliPath = config.get<string>('arduinoCliPath') || 'arduino-cli';
        const dataDir = config.get<string>('arduinoDataDir');
        const options = dataDir ? { env: { ARDUINO_DIRECTORIES_USER: dataDir } } : undefined;

        const task = new vscode.Task({ type: 'process' }, vscode.TaskScope.Workspace, name, 'VS Arduino', new vscode.ProcessExecution(cliPath, args, options), []);
        task.presentationOptions = { reveal: vscode.TaskRevealKind.Always, focus: true, panel: vscode.TaskPanelKind.Dedicated };

        if (token?.isCancellationRequested) { throw new vscode.CancellationError(); }
        const execution = await vscode.tasks.executeTask(task);

        const listeners: vscode.Disposable[] = [];
        try {
            const exitCode = await new Promise<number | undefined>(resolve => {
                listeners.push(
                    vscode.tasks.onDidEndTaskProcess(e => { if (e.execution === execution) { resolve(e.exitCode); } }),
                    vscode.tasks.onDidEndTask(e => { if (e.execution === execution) { resolve(undefined); } })
                );
                if (token) {
                    listeners.push(token.onCancellationRequested(() => execution.terminate()));
                    if (token.isCancellationRequested) { execution.terminate(); }
                }
            });
            if (token?.isCancellationRequested) { throw new vscode.CancellationError(); }
            if (exitCode !== 0) {
                throw new Error(exitCode === undefined ? 'Command did not run to completion' : `Command failed with exit code ${exitCode}`);
            }
        } finally {
            listeners.forEach(listener => listener.dispose());
        }
    }

    private killProcess(child: ChildProcess): void {
        if (!child || child.killed) { return; }
        if (os.platform() === 'win32' && child.pid) {
            exec(`taskkill /pid ${child.pid} /T /F`, () => {});
        } else {
            child.kill('SIGTERM');
        }
    }

    private runCliCommandStream(args: string[], token?: vscode.CancellationToken): Promise<{ stdout: string, stderr: string }> {
        return new Promise((resolve, reject) => {
            const config = vscode.workspace.getConfiguration('vs-arduino');
            const cliPath = config.get<string>('arduinoCliPath') || 'arduino-cli';
            const dataDir = config.get<string>('arduinoDataDir');

            const mappedArgs = args.map(a => a.includes(' ') ? `"${a}"` : a);
            const env = dataDir ? { ...process.env, ARDUINO_DIRECTORIES_USER: dataDir } : process.env;
            const child = spawn(`"${cliPath}"`, mappedArgs, { shell: true, env });
            let stdoutStr = '';
            let stderrStr = '';
            let isCancelled = false;

            let cancellationListener: vscode.Disposable | undefined;
            if (token) {
                if (token.isCancellationRequested) {
                    this.killProcess(child);
                    return reject(new vscode.CancellationError());
                }
                cancellationListener = token.onCancellationRequested(() => {
                    isCancelled = true;
                    this.outputChannel.appendLine('\n[Process] Cancellation requested by user. Terminating process...');
                    this.killProcess(child);
                });
            }

            child.stdout.on('data', (data: Buffer) => {
                const str = data.toString();
                stdoutStr += str;
                this.outputChannel.append(str);
            });

            child.stderr.on('data', (data: Buffer) => {
                const str = data.toString();
                stderrStr += str;
                this.outputChannel.append(str);
            });

            child.on('close', (code: number) => {
                cancellationListener?.dispose();
                if (isCancelled) {
                    reject(new vscode.CancellationError());
                } else if (code === 0) {
                    resolve({ stdout: stdoutStr, stderr: stderrStr });
                } else {
                    const err = new Error(`Command failed with exit code ${code}`);
                    (err as any).stderr = stderrStr;
                    (err as any).stdout = stdoutStr;
                    reject(err);
                }
            });

            child.on('error', (err: Error) => {
                cancellationListener?.dispose();
                reject(err);
            });
        });
    }
}

export async function updatePort(this: any, newPort: string): Promise<void> {
    const currentConfig = await this.getConfig();
    const detectedBoard = await this.autoDetectBoard(newPort);
    
    let resolvedFqbn = currentConfig.fqbn;

    if (!resolvedFqbn && detectedBoard && detectedBoard.fqbn) {
        resolvedFqbn = detectedBoard.fqbn;
    }

    const updatedConfig = {
        ...currentConfig,
        port: newPort,
        fqbn: resolvedFqbn
    };

    await this.saveConfig(updatedConfig);
    this.broadcastConfigChange(updatedConfig);
}

