package main

import (
	"encoding/json"
	"errors"
	"path"
	"strings"
)

// Keep update deliberately limited: Docker adds new HostConfig options over time.
const resourceFields = "CpuShares Memory BlkioWeight BlkioWeightDevice BlkioDeviceReadBps BlkioDeviceWriteBps BlkioDeviceReadIOps BlkioDeviceWriteIOps CpuPeriod CpuQuota CpuRealtimePeriod CpuRealtimeRuntime CpusetCpus CpusetMems MemoryReservation MemorySwap MemorySwappiness NanoCpus OomKillDisable PidsLimit Ulimits CpuCount CpuPercent IOMaximumIOps IOMaximumBandwidth"

var allowedSecurityOpts = map[string]bool{"seccomp=builtin": true, "apparmor=docker-default": true, "no-new-privileges": true, "no-new-privileges=true": true}

const caps = "CHOWN DAC_OVERRIDE FOWNER FSETID KILL SETGID SETUID SETPCAP NET_BIND_SERVICE AUDIT_WRITE"

func validateCreate(o object) error {
	// dockerode sends its whole options object as the body, so the container
	// name (also in the query string, where Docker reads it) arrives as "name".
	// The body has no Name field, so Docker ignores it.
	if err := onlyKeys(o, "name Hostname Domainname User AttachStdin AttachStdout AttachStderr ExposedPorts Tty OpenStdin StdinOnce Env Cmd Healthcheck ArgsEscaped Image Volumes WorkingDir Entrypoint NetworkDisabled MacAddress OnBuild Labels StopSignal StopTimeout Shell HostConfig NetworkingConfig"); err != nil {
		return err
	}
	l := labels(o)
	if l["t3m.role"] != "" {
		return errors.New("creating service role labels is not allowed")
	}
	if !(l["t3m.env"] == "1" && l["t3m.name"] != "") && l["t3m.probe"] != "1" {
		return errors.New("create requires environment or probe labels")
	}
	var hc object
	if raw, ok := o["HostConfig"]; ok && string(raw) != "null" {
		if json.Unmarshal(raw, &hc) != nil {
			return errors.New("invalid HostConfig")
		}
	}
	if err := onlyKeys(hc, resourceFields+" Binds Mounts NetworkMode Privileged CapAdd CapDrop Devices DeviceRequests DeviceCgroupRules PidMode IpcMode UTSMode UsernsMode CgroupnsMode SecurityOpt Sysctls VolumesFrom Links ExtraHosts Runtime PortBindings RestartPolicy Init ReadonlyRootfs ShmSize Tmpfs Dns DnsOptions DnsSearch OomScoreAdj AutoRemove LogConfig StorageOpt GroupAdd PublishAllPorts MaskedPaths ReadonlyPaths ContainerIDFile"); err != nil {
		return err
	}
	if err := falseField(hc, "Privileged"); err != nil {
		return err
	}
	if err := falseField(hc, "PublishAllPorts"); err != nil {
		return err
	}
	for _, key := range []string{"Devices", "DeviceRequests", "DeviceCgroupRules", "Sysctls", "VolumesFrom", "Links", "Runtime", "PortBindings", "StorageOpt", "ContainerIDFile"} {
		if err := emptyField(hc, key); err != nil {
			return err
		}
	}
	// Dropping Docker's masked/read-only paths would remove its default protection.
	for _, key := range []string{"MaskedPaths", "ReadonlyPaths"} {
		if _, ok := hc[key]; ok {
			return errors.New("overriding protected paths is not allowed")
		}
	}
	for _, key := range []string{"PidMode", "IpcMode", "UTSMode", "UsernsMode", "CgroupnsMode"} {
		value, err := optionalString(hc, key)
		if err != nil {
			return err
		}
		value = strings.ToLower(value)
		if value == "host" || strings.HasPrefix(value, "container:") {
			return errors.New("host and container namespace sharing is not allowed")
		}
	}
	mode, err := optionalString(hc, "NetworkMode")
	if err != nil {
		return err
	}
	if mode != "" && mode != "none" && !networkName.MatchString(mode) {
		return errors.New("network mode is not allowed")
	}
	additions, err := stringList(hc, "CapAdd")
	if err != nil {
		return err
	}
	for _, cap := range additions {
		if !strings.Contains(" "+caps+" ", " "+cap+" ") {
			return errors.New("capability is not allowed")
		}
	}
	opts, err := stringList(hc, "SecurityOpt")
	if err != nil {
		return err
	}
	// Allowlist, not denylist: "seccomp=<profile JSON>" or "apparmor=<other host profile>"
	// would otherwise replace the default confinement without saying "unconfined".
	for _, opt := range opts {
		if !allowedSecurityOpts[strings.ReplaceAll(opt, ":", "=")] {
			return errors.New("security option is not allowed")
		}
	}
	binds, err := stringList(hc, "Binds")
	if err != nil {
		return err
	}
	for _, bind := range binds {
		parts := strings.Split(bind, ":")
		if len(parts) < 2 || len(parts) > 3 || !volumeName.MatchString(parts[0]) || !path.IsAbs(parts[1]) {
			return errors.New("only t3env named-volume binds are allowed")
		}
	}
	var mounts []object
	if raw, ok := hc["Mounts"]; ok {
		if json.Unmarshal(raw, &mounts) != nil {
			return errors.New("invalid mounts")
		}
	}
	for _, mount := range mounts {
		if err := onlyKeys(mount, "Type Source Target ReadOnly Consistency VolumeOptions"); err != nil {
			return err
		}
		if stringField(mount, "Type") != "volume" || !volumeName.MatchString(stringField(mount, "Source")) || !path.IsAbs(stringField(mount, "Target")) {
			return errors.New("only t3env volume mounts are allowed")
		}
		if raw, ok := mount["VolumeOptions"]; ok {
			var opts object
			if json.Unmarshal(raw, &opts) != nil {
				return errors.New("invalid volume options")
			}
			if err := onlyKeys(opts, "NoCopy Labels Subpath"); err != nil {
				return err
			}
		}
	}
	if raw, ok := o["NetworkingConfig"]; ok && string(raw) != "null" {
		var nc object
		if json.Unmarshal(raw, &nc) != nil {
			return errors.New("invalid networking config")
		}
		if err := onlyKeys(nc, "EndpointsConfig"); err != nil {
			return err
		}
		var endpoints map[string]json.RawMessage
		if raw, ok := nc["EndpointsConfig"]; ok {
			if json.Unmarshal(raw, &endpoints) != nil {
				return errors.New("invalid endpoints")
			}
		}
		for name := range endpoints {
			if !networkName.MatchString(name) {
				return errors.New("endpoint network is not allowed")
			}
		}
	}
	return nil
}
func optionalString(o object, key string) (string, error) {
	raw, ok := o[key]
	if !ok || string(raw) == "null" {
		return "", nil
	}
	var value string
	if json.Unmarshal(raw, &value) != nil {
		return "", errors.New("invalid string field")
	}
	return value, nil
}
func stringList(o object, key string) ([]string, error) {
	raw, ok := o[key]
	if !ok {
		return nil, nil
	}
	var list []string
	if json.Unmarshal(raw, &list) != nil {
		return nil, errors.New("invalid string list")
	}
	return list, nil
}
func validateVolume(o object) error {
	if err := onlyKeys(o, "Name Labels Driver DriverOpts"); err != nil {
		return err
	}
	if !volumeName.MatchString(stringField(o, "Name")) || labels(o)["t3m.env"] != "1" {
		return errors.New("volume requires t3env name and environment label")
	}
	driver, err := optionalString(o, "Driver")
	if err != nil {
		return err
	}
	if driver != "" && driver != "local" {
		return errors.New("volume driver is not allowed")
	}
	// Local driver options can mount arbitrary host paths, bypassing bind checks.
	return emptyField(o, "DriverOpts")
}
func validateNetwork(o object) error {
	if err := onlyKeys(o, "Name Driver Labels IPAM Options CheckDuplicate Attachable"); err != nil {
		return err
	}
	if !networkName.MatchString(stringField(o, "Name")) || labels(o)["t3m.env"] != "1" || stringField(o, "Driver") != "bridge" {
		return errors.New("network requires t3env name, bridge driver and environment label")
	}
	if err := falseField(o, "Attachable"); err != nil {
		return err
	}
	if raw, ok := o["Options"]; ok {
		var opts map[string]string
		if json.Unmarshal(raw, &opts) != nil {
			return errors.New("invalid network options")
		}
		for key, value := range opts {
			if (key != "com.docker.network.bridge.enable_icc" && key != "com.docker.network.bridge.enable_ip_masquerade") || (value != "true" && value != "false") {
				return errors.New("network option is not allowed")
			}
		}
	}
	if raw, ok := o["IPAM"]; ok && string(raw) != "null" {
		var ipam object
		if json.Unmarshal(raw, &ipam) != nil {
			return errors.New("invalid IPAM")
		}
		if err := onlyKeys(ipam, "Driver Config Options"); err != nil {
			return err
		}
		driver, err := optionalString(ipam, "Driver")
		if err != nil {
			return err
		}
		if driver != "" && driver != "default" {
			return errors.New("IPAM driver is not allowed")
		}
		if err := emptyField(ipam, "Options"); err != nil {
			return err
		}
	}
	return nil
}
