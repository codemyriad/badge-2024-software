# Browser overlay of sim/fakes/imu.py: the page owns the sensor values
# (real device motion on phones/tablets, the tilt pad or pointer hover on
# desktops) and streams them into the worker; chost.imu(i) reads them back.
#
# Axis conventions match the badge's LSM6DS3 as exposed by the firmware:
#   acc_read()  -> (x, y, z) m/s²  — resting face-up ≈ (0, 0, +9.8)
#   gyro_read() -> (x, y, z) deg/s
# There is no magnetometer on the badge, hence no compass API to fake.

from typing import Tuple

import chost


def acc_read() -> Tuple[float, float, float]:
    """Returns current x, y, z accelerations in m/s**2."""
    return (float(chost.imu(0)), float(chost.imu(1)), float(chost.imu(2)))


def gyro_read() -> Tuple[float, float, float]:
    """Returns current x, y, z rotation rate in degrees/s."""
    return (float(chost.imu(3)), float(chost.imu(4)), float(chost.imu(5)))


def pressure_read() -> Tuple[float, float]:
    """Returns current pressure in Pa and temperature in degree C."""
    return (101325.0, 21.0)


def step_counter_read() -> int:
    return 0
